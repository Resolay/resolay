import {
  type ActorId,
  type CommentId,
  createCommentRoute,
  type Task,
  type TaskDetail,
  type TaskId,
} from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import {
  notifyManager,
  type QueryClient,
  useQuery,
} from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import {
  api,
  captureSession,
  meQuery,
  offlineMessage,
  saveChange,
  showSavedTask,
  taskQuery,
} from "./api.ts";
import { connectivity } from "./connectivity.ts";
import { holding } from "./hand-back.ts";
import { problemMessage } from "./problem-message.ts";
import {
  confirmedPerson,
  onSessionChange,
  sessionEnded,
} from "./session-tabs.ts";
import { createTabDraftStore } from "./tab-draft.ts";
import { inTurn } from "./task-writes.ts";
import { onConnectivityChange } from "./ui/use-online.ts";

type Confirmed = {
  id?: string;
  kind: "title" | "description" | "comment" | "reply" | "note";
  slot: string;
  taskId: TaskId;
  identifier: string;
  text: string;
  over?: string[];
  parentId?: CommentId | null;
  answer?: { seen: TaskDetail; delegateId: ActorId | null };
};

export type Unsent = Confirmed & {
  id: string;
  state?: "waiting" | "stopped";
  problem?: string;
};

export const lostTask =
  "This task cannot be found, or you no longer have access to it. Your text was not sent.";

export const changedSince = ({ identifier }: { identifier: string }) =>
  new Error(
    `${identifier} changed since this page loaded, so your change was not saved. The page now shows the latest.`,
  );

const store = createTabDraftStore<Unsent[]>("resolay-unsent-texts", true);
const watchers = new Set<() => void>();
const answers = new Map<string, PromiseWithResolvers<Task | null>>();
let kept: { person?: string; texts: Unsent[] } = { texts: [] };
let timer: ReturnType<typeof setTimeout> | undefined;

const waiting = (text: Unsent): Unsent => ({
  ...text,
  state: "waiting",
  problem: text.over
    ? "Not saved yet. It is saved when you are back online."
    : "Not sent yet. It is sent when you are back online.",
});

export function unsentTexts(): readonly Unsent[] {
  const person = confirmedPerson();
  if (person && person !== kept.person) {
    const stored = store.read(person) ?? [];
    const texts = stored.map((text) => (text.state ? text : waiting(text)));
    kept = { person, texts };
  }
  return kept.texts;
}

function keep(texts: Unsent[]) {
  const person = confirmedPerson();
  if (!person) return;
  kept = { person, texts };
  store.write(person, texts.length > 0 ? texts : undefined);
  for (const changed of watchers) changed();
}

function change(key: string, next: (text: Unsent) => Unsent[]) {
  const chosen = ({ id, slot }: Unsent) => id === key || slot === key;
  if (unsentTexts().some(chosen))
    keep(unsentTexts().flatMap((text) => (chosen(text) ? next(text) : [text])));
}

export const forgetText = (key: string) => change(key, () => []);

export function forgetUnsent(keepForUserId?: string) {
  store.forget(keepForUserId);
  if (kept.person !== keepForUserId) kept = { texts: [] };
}

export function useUnsent() {
  useQuery({ ...meQuery, enabled: false });
  return useSyncExternalStore((changed) => {
    watchers.add(changed);
    return () => watchers.delete(changed);
  }, unsentTexts);
}

async function saveField(
  client: QueryClient,
  unsent: Unsent,
  seen: TaskDetail,
): Promise<Task> {
  const { identifier, text, over } = unsent;
  const field = unsent.kind === "title" ? "title" : "description";
  if (seen[field] === text) return seen;
  if (!over?.includes(seen[field]))
    throw new Error(`The ${field} changed while you were editing.`);
  try {
    return (await saveChange(seen, { [field]: text })).task;
  } catch (error) {
    if (!isProblem(error, "precondition-failed")) throw error;
    const fresh = { ...taskQuery(identifier), staleTime: 0 };
    return saveField(client, unsent, await client.fetchQuery(fresh));
  }
}

async function deliver(client: QueryClient, unsent: Unsent) {
  const { id, identifier, text, over, answer, parentId = null } = unsent;
  if (over) {
    change(id, (now) => [{ ...now, over: [...new Set([...over, text])] }]);
    const seen = await client.ensureQueryData(taskQuery(identifier));
    return saveField(client, unsent, seen);
  }
  if (answer) {
    const { seen, delegateId } = answer;
    const body = { delegateId, ...(text && { handoffNote: text }) };
    const same = (now: TaskDetail) => holding(now) === holding(seen);
    const saved = await saveChange(
      seen,
      body,
      (latest) => (same(latest) ? body : null),
      (sent) => {
        change(id, (now) => [{ ...now, answer: { seen: sent, delegateId } }]);
        return id;
      },
    );
    return saved.task;
  }
  await api.request(createCommentRoute, {
    params: { ref: identifier },
    body: { body: text, parentId },
    headers: { "idempotency-key": id },
  });
  void client.invalidateQueries({ queryKey: ["notifications"] });
  return null;
}

const notAnswered = (error: unknown) =>
  error instanceof TypeError ||
  (error instanceof Error && error.message === offlineMessage) ||
  isProblem(error, "unauthenticated") ||
  isProblem(error, "idempotency-key-in-use");

async function attempt(client: QueryClient, id: string) {
  const line = unsentTexts().filter(({ state }) => state !== "stopped");
  const unsent = line.find((text) => text.id === id);
  if (!unsent) return;
  const { taskId, text, over } = unsent;
  const session = captureSession(client);
  try {
    if (line.find((text) => text.taskId === taskId) !== unsent)
      throw new Error(offlineMessage);
    const saved = await deliver(client, unsent);
    if (saved) showSavedTask(client, saved, session);
    await new Promise<void>((shown) =>
      notifyManager.schedule(() => {
        change(id, (now) =>
          now.text === text ? [] : [{ ...now, over: [text] }],
        );
        shown();
      }),
    );
    if (!unsentTexts().some((text) => text.id === id))
      answers.get(id)?.resolve(saved);
  } catch (error) {
    if (notAnswered(error)) {
      change(id, (now) => [waiting(now)]);
      if (!over) answers.get(id)?.resolve(null);
      clearTimeout(timer);
      timer = setTimeout(sendWaiting, 1000, client);
      return;
    }
    const problem = isProblem(error, "precondition-failed")
      ? changedSince(unsent)
      : isProblem(error, "not-found")
        ? new Error(lostTask)
        : (error as Error);
    change(id, (now) => {
      const next = { ...now, ...(over && { over }) };
      if (now.text !== text) return [next];
      answers.get(id)?.reject(problem);
      return [{ ...next, state: "stopped", problem: problemMessage(problem) }];
    });
  }
  void client.invalidateQueries({ queryKey: ["tasks"] });
}

export function answerTo(id: string) {
  const answer = answers.get(id) ?? Promise.withResolvers<Task | null>();
  answers.set(id, answer);
  const done = () => answers.delete(id);
  answer.promise.then(done, done);
  return answer.promise;
}

export function sendText(client: QueryClient, confirmed: Confirmed) {
  const before = unsentTexts().find(({ id, slot, parentId }) =>
    parentId === undefined ? slot === confirmed.slot : id === confirmed.id,
  );
  const open = before?.over && before.state !== "stopped";
  if (open && before.text === confirmed.text) return answerTo(before.id);
  const next: Unsent = open
    ? { ...before, text: confirmed.text }
    : { id: idempotencyKey(), ...confirmed };
  keep([...unsentTexts().filter((text) => text !== before), next]);
  const answer = answerTo(next.id);
  void inTurn(next.taskId, () => attempt(client, next.id));
  return answer;
}

function sendWaiting(client: QueryClient) {
  if (connectivity.current() === "offline" || sessionEnded()) return;
  for (const { id, taskId, state } of unsentTexts())
    if (state === "waiting") void inTurn(taskId, () => attempt(client, id));
}

export function followUnsent(client: QueryClient) {
  const send = () => sendWaiting(client);
  const warn = (event: BeforeUnloadEvent) =>
    unsentTexts().length > 0 && event.preventDefault();
  window.addEventListener("beforeunload", warn);
  const stops = [onConnectivityChange(send), onSessionChange(send)];
  send();
  return () => {
    window.removeEventListener("beforeunload", warn);
    for (const stop of stops) stop();
  };
}
