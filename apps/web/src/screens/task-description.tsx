import type { Task, TaskDetail } from "@resolay/schema";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useRef, useState } from "react";
import { taskQuery } from "../api.ts";
import {
  type DescriptionDraft,
  isNewerThanTheRefusedSave,
  pendingSave,
  preconditionFailed,
  receiveSnapshot,
  resolveConflict,
  type Snapshot,
  savedAs,
  startDraft,
} from "../description-draft.ts";
import { parseMarkdown, serializeMarkdown } from "../markdown/format.ts";
import { sessionEnded } from "../session-tabs.ts";
import { FormAlert } from "../ui/form-alert.tsx";
import {
  MarkdownEditor,
  type MarkdownEditorHandle,
  type MentionSource,
} from "../ui/markdown.tsx";
import { NewerVersion } from "../ui/newer-version.tsx";
import {
  answerTo,
  forgetText,
  sendText,
  unsentTexts,
  useUnsent,
} from "../unsent.ts";

const normalize = (markdown: string) =>
  serializeMarkdown(parseMarkdown(markdown));

const snapshotOf = ({ version, description }: Snapshot): Snapshot => ({
  version,
  description,
});

const idleBeforeSave = 1000;

type Screen = {
  editor: RefObject<MarkdownEditorHandle | null>;
  show: (conflict: Snapshot | null) => void;
};

type DescriptionSync = ReturnType<typeof descriptionSync>;

const syncByTask = new Map<string, DescriptionSync>();

window.addEventListener("beforeunload", (event) => {
  const unsaved = [...syncByTask.values()].filter((sync) => sync.hasUnsaved());
  for (const sync of unsaved) void sync.flush();
  if (unsaved.length > 0) event.preventDefault();
});

let pressed = false;
for (const type of ["mousedown", "mouseup", "dragend", "contextmenu"]) {
  const track = () => {
    pressed = type === "mousedown";
    if (!pressed) for (const sync of syncByTask.values()) sync.left();
  };
  window.addEventListener(type, track, true);
}

function descriptionSync({
  taskId,
  identifier,
  initial,
  queryClient,
}: {
  taskId: TaskDetail["id"];
  identifier: string;
  initial: Snapshot;
  queryClient: QueryClient;
}) {
  const slot = `${taskId}/description`;
  const unsent = unsentTexts().find((each) => each.slot === slot);
  const before = unsent?.over?.[0] ?? initial.description;
  const version = unsent ? 0 : initial.version;
  let draft = startDraft({ version, description: before }, normalize);
  let text = unsent?.text ?? normalize(initial.description);
  let latest = initial;
  let saving = false;
  let screen: Screen | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const hasUnsaved = () =>
    saving || draft.conflict !== null || pendingSave(draft, text) !== null;
  const settle = (next: DescriptionDraft) => {
    draft = next;
    screen?.show(draft.conflict);
    if (hasUnsaved()) return;
    forgetText(slot);
    if (screen === null) syncByTask.delete(taskId);
  };
  const replaceEditor = (markdown: string) => {
    screen?.editor.current?.setMarkdown(markdown);
    text = normalize(markdown);
  };
  const receive = (snapshot: Snapshot) => {
    latest = snapshot;
    if (saving) return;
    const outcome = receiveSnapshot(draft, snapshot, text, normalize);
    if (outcome.kind === "replace-editor") {
      if (pressed || screen?.editor.current?.hasFocus()) return;
      replaceEditor(outcome.markdown);
    }
    settle(outcome.draft);
  };
  const follow = async (answer: Promise<Task | null>) => {
    saving = true;
    const saved = await answer.catch(() => null);
    saving = false;
    if (!saved) {
      const cached = queryClient.getQueryData(taskQuery(identifier).queryKey);
      const known = cached ? snapshotOf(cached) : latest;
      const newer = isNewerThanTheRefusedSave(draft, known);
      settle(newer ? preconditionFailed(draft, known, text, normalize) : draft);
      return;
    }
    settle(savedAs(snapshotOf(saved), saved.description));
    receive(latest);
    await flush();
  };
  const flush = async (): Promise<void> => {
    clearTimeout(timer);
    if (!saving && pendingSave(draft, text) === null) {
      if (!draft.conflict) forgetText(slot);
      return;
    }
    const over = [draft.base.description];
    const confirmed = { slot, taskId, identifier, text, over };
    const answer = sendText(queryClient, { kind: "description", ...confirmed });
    if (!saving) await follow(answer);
  };
  if (unsent?.state === "waiting") void follow(answerTo(unsent.id));
  const sync = {
    receive,
    flush,
    hasUnsaved,
    text: () => text,
    attach: (next: Screen) => {
      screen = next;
      syncByTask.set(taskId, sync);
      next.show(draft.conflict);
    },
    detach: () => {
      screen = null;
      settle(draft);
      void flush();
    },
    left: () => void setTimeout(() => sessionEnded() || receive(latest)),
    edited: (markdown: string) => {
      text = markdown;
      if (!hasUnsaved()) forgetText(slot);
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), idleBeforeSave);
    },
    keepMine: () => {
      settle(resolveConflict(draft, normalize));
      void flush();
    },
    takeNewer: () => {
      if (draft.conflict !== null) replaceEditor(draft.conflict.description);
      settle(resolveConflict(draft, normalize));
    },
  };
  return sync;
}

export function TaskDescription({
  task,
  mentions,
}: {
  task: TaskDetail;
  mentions: MentionSource;
}) {
  const queryClient = useQueryClient();
  const editor = useRef<MarkdownEditorHandle>(null);
  const [conflict, show] = useState<Snapshot | null>(null);
  const problem = useUnsent().find(
    ({ slot }) => slot === `${task.id}/description`,
  )?.problem;
  const [sync] = useState(
    () =>
      syncByTask.get(task.id) ??
      descriptionSync({
        taskId: task.id,
        identifier: task.identifier,
        initial: snapshotOf(task),
        queryClient,
      }),
  );
  const { version, description } = task;

  useEffect(() => {
    sync.attach({ editor, show });
    return sync.detach;
  }, [sync]);

  useEffect(() => {
    sync.receive({ version, description });
  }, [sync, version, description]);

  return (
    <section aria-label="Description" onBlur={sync.left}>
      <MarkdownEditor
        taskEnter
        ref={editor}
        label={{ "aria-label": "Description" }}
        variant="bare"
        defaultValue={sync.text()}
        placeholder="Add description…"
        mentions={mentions}
        onChange={sync.edited}
        onBlur={() => void sync.flush()}
      />
      {conflict ? (
        <NewerVersion
          key={conflict.version}
          of="description"
          source={conflict.description}
          onUse={sync.takeNewer}
          onKeep={sync.keepMine}
        />
      ) : (
        problem && <FormAlert>{problem}</FormAlert>
      )}
    </section>
  );
}
