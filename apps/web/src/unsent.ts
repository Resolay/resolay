import {
  type CommentId,
  createCommentRoute,
  type Task,
  type TaskDetail,
  type TaskId,
  type UpdateTask,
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
import type { Written } from "./task-undo.ts";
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
  answer?: { seen: TaskDetail } & Pick<UpdateTask, "delegateId" | "assigneeId">;
};

export type Unsent = Confirmed & {
  id: string;
  state?: "waiting" | "stopped";
  problem?: string;
  running?: boolean;
  tried?: number | undefined;
};

export const lostTask =
  "This task cannot be found, or you no longer have access to it. Your text was not sent.";

const lostTaskAfterAnAttempt =
  "This task cannot be found, or you no longer have access to it. It’s unclear whether this text was sent.";

export const changedSince = ({ identifier }: { identifier: string }) =>
  new Error(
    `${identifier} changed since this page loaded, so your change was not saved. The page now shows the latest.`,
  );

export type ProjectDraft = {
  projectSlot: string;
  value: string;
  original: string;
  queued?: boolean;
};
const store = createTabDraftStore<(Unsent | ProjectDraft)[]>(
  "resolay-unsent-texts",
);
const projectDraft = (text: Unsent | ProjectDraft) => "projectSlot" in text;

export function projectDrafts(person: string) {
  return (store.read(person) ?? []).filter(projectDraft);
}

export function keepProjectDraft(
  person: string,
  slot: string,
  draft?: ProjectDraft,
) {
  if (person !== confirmedPerson()) return;
  const texts = (store.read(person) ?? []).filter(
    (text) => !projectDraft(text) || text.projectSlot !== slot,
  );
  if (draft) texts.push(draft);
  store.write(person, texts.length ? texts : undefined);
}
export let textsStored = true;
const watchers = new Set<() => void>();
const answers = new Map<string, PromiseWithResolvers<Task | null>>();
let kept: { person?: string; texts: Unsent[] } = { texts: [] };
let timer: ReturnType<typeof setTimeout> | undefined;
let pause = 1000;
const keyIsKept = 23 * 60 * 60 * 1000;

const waiting = (text: Unsent): Unsent => ({
  ...text,
  state: "waiting",
  running: false,
  problem: text.over
    ? "Not saved yet. It is saved when you are back online."
    : text.tried !== undefined &&
        (text.kind === "comment" || text.kind === "reply")
      ? "It’s unclear whether this comment arrived. We’ll check when you’re back online."
      : "Not sent yet. It is sent when you are back online.",
});

export function unsentTexts(): readonly Unsent[] {
  const person = confirmedPerson();
  if (person && person !== kept.person) {
    const stored = (store.read(person) ?? []).filter(
      (text): text is Unsent => !projectDraft(text),
    );
    const texts = stored.map((text) =>
      text.state === "stopped" ? text : waiting(text),
    );
    kept = { person, texts };
  }
  return kept.texts;
}

function keep(texts: Unsent[]) {
  const person = confirmedPerson();
  if (!person) return;
  kept = { person, texts };
  const all = [...texts, ...projectDrafts(person)];
  textsStored = store.write(person, all.length > 0 ? all : undefined);
  if (!textsStored) store.forget();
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
  return useSyncExternalStore(
    (changed) => {
      watchers.add(changed);
      return () => watchers.delete(changed);
    },
    unsentTexts,
    () => [],
  );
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
  if (connectivity.current() !== "offline" && !over.includes(text))
    change(unsent.id, (now) => [{ ...now, over: [...over, text] }]);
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
    const seen = await client.ensureQueryData(taskQuery(identifier));
    return saveField(client, unsent, seen);
  }
  if (answer) {
    const { seen, ...to } = answer;
    const body = { ...to, ...(text && { handoffNote: text }) };
    const same = (now: TaskDetail) => holding(now) === holding(seen);
    const saved = await saveChange(
      seen,
      body,
      (latest) => (same(latest) ? body : null),
      (sent) => {
        change(id, (now) => [{ ...now, answer: { seen: sent, ...to } }]);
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
  (isProblem(error) && [502, 503, 504].includes(error.status)) ||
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
    const leaves = connectivity.current() !== "offline";
    const tried = unsent.tried ?? (leaves ? Date.now() : undefined);
    if (!over && tried && Date.now() - tried > keyIsKept)
      throw new Error(
        "This may have been sent already. Look for it on the task before you send it again.",
      );
    change(id, (now) => [{ ...now, running: true, tried }]);
    const saved = await deliver(client, unsent);
    pause = 1000;
    if (saved) showSavedTask(client, saved, session);
    if (saved && unsent.answer && session?.isCurrent())
      onAnswer?.({ before: unsent.answer.seen, saved });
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
      const { tried } = unsent;
      const never = isProblem(error, "unauthenticated") && { tried };
      change(id, (now) => [waiting({ ...now, ...never })]);
      if (!over) answers.get(id)?.resolve(null);
      clearTimeout(timer);
      const next = Math.min(pause * 2, 60_000);
      timer = setTimeout(sendWaiting, pause, client, next);
      return;
    }
    const problem = isProblem(error, "precondition-failed")
      ? changedSince(unsent)
      : isProblem(error, "not-found")
        ? new Error(
            unsent.tried === undefined ? lostTask : lostTaskAfterAnAttempt,
          )
        : (error as Error);
    change(id, (now) => {
      const next = { ...now, running: false, ...(over && { over }) };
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
  if (before?.answer && !confirmed.id) return Promise.resolve(null);
  const open = before?.over && before.state !== "stopped";
  if (open && before.text === confirmed.text) return answerTo(before.id);
  const next: Unsent = open
    ? { ...before, text: confirmed.text }
    : { id: idempotencyKey(), ...confirmed, tried: undefined };
  keep([...unsentTexts().filter((text) => text !== before), next]);
  const answer = answerTo(next.id);
  void inTurn(next.taskId, () => attempt(client, next.id));
  return answer;
}

function sendWaiting(client: QueryClient, next = 1000) {
  pause = next;
  if (connectivity.current() === "offline" || sessionEnded()) return;
  for (const { id, taskId, state } of unsentTexts())
    if (state === "waiting") void inTurn(taskId, () => attempt(client, id));
}

type OnAnswer = (written: Written) => void;
let onAnswer: OnAnswer | undefined;

export function followUnsent(client: QueryClient, record?: OnAnswer) {
  onAnswer = record;
  const send = () => sendWaiting(client);
  const warn = (event: BeforeUnloadEvent) =>
    unsentTexts().length > 0 && event.preventDefault();
  window.addEventListener("beforeunload", warn);
  const stops = [onConnectivityChange(send), onSessionChange(send)];
  send();
  return () => {
    onAnswer = undefined;
    window.removeEventListener("beforeunload", warn);
    for (const stop of stops) stop();
  };
}
