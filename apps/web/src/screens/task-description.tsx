import { type TaskDetail, updateTaskRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useRef, useState } from "react";
import { api, captureSession, showSavedTask, taskQuery } from "../api.ts";
import {
  type DescriptionDraft,
  isNewerThanTheRefusedSave,
  pendingSave,
  preconditionFailed,
  receiveSnapshot,
  resolveConflict,
  type Save,
  type Snapshot,
  savedAs,
  startDraft,
} from "../description-draft.ts";
import { parseMarkdown, serializeMarkdown } from "../markdown/format.ts";
import { sessionEnded } from "../session-tabs.ts";
import { inTurn } from "../task-writes.ts";
import { Button } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import {
  Markdown,
  MarkdownEditor,
  type MarkdownEditorHandle,
  type MentionSource,
} from "../ui/markdown.tsx";
import { resendWhenConnected } from "../ui/use-online.ts";

const normalize = (markdown: string) =>
  serializeMarkdown(parseMarkdown(markdown));

const snapshotOf = ({ version, description }: Snapshot): Snapshot => ({
  version,
  description,
});

const idleBeforeSave = 1000;

type Shown = { conflict: Snapshot | null; error: Error | null };

type Screen = {
  editor: RefObject<MarkdownEditorHandle | null>;
  show: (shown: Shown) => void;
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
  taskId: string;
  identifier: string;
  initial: Snapshot;
  queryClient: QueryClient;
}) {
  let draft = startDraft(initial, normalize);
  let text = normalize(initial.description);
  let latest = initial;
  let saving = false;
  let screen: Screen | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let error: Error | null = null;

  const hasUnsaved = () =>
    saving || draft.conflict !== null || pendingSave(draft, text) !== null;
  const shown = (): Shown => ({ conflict: draft.conflict, error });
  const settle = (next: DescriptionDraft) => {
    draft = next;
    if (draft.conflict !== null) error = null;
    screen?.show(shown());
    if (screen === null && !hasUnsaved()) syncByTask.delete(taskId);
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
  const send = async (save: Save): Promise<DescriptionDraft> => {
    try {
      const session = captureSession(queryClient);
      const { task } = await inTurn(taskId, async () => {
        const written = await api.request(updateTaskRoute, {
          params: { ref: identifier },
          headers: { "if-match": save.ifMatch },
          body: { description: save.description },
        });
        showSavedTask(queryClient, written.task, session);
        return written;
      });
      void queryClient.invalidateQueries({
        queryKey: ["tasks", task.identifier],
      });
      return savedAs(snapshotOf(task), save.description);
    } catch (caught) {
      if (!isProblem(caught, "precondition-failed")) throw caught;
      const fresh = await queryClient.fetchQuery({
        ...taskQuery(identifier),
        staleTime: 0,
      });
      const latest = snapshotOf(fresh);
      if (!isNewerThanTheRefusedSave(draft, latest)) throw caught;
      return preconditionFailed(draft, latest, text, normalize);
    }
  };
  const flush = async (): Promise<void> => {
    clearTimeout(timer);
    const save = saving ? null : pendingSave(draft, text);
    if (save === null) return;
    saving = true;
    try {
      const next = await send(save);
      error = null;
      settle(next);
    } catch (caught) {
      error = caught instanceof Error ? caught : new Error(String(caught));
      error = resendWhenConnected(error, () => void flush());
      settle(draft);
      return;
    } finally {
      saving = false;
    }
    receive(latest);
    await flush();
  };
  const sync = {
    receive,
    flush,
    hasUnsaved,
    text: () => text,
    attach: (next: Screen) => {
      screen = next;
      syncByTask.set(taskId, sync);
      next.show(shown());
    },
    detach: () => {
      screen = null;
      settle(draft);
      void flush();
    },
    left: () => void setTimeout(() => sessionEnded() || receive(latest)),
    edited: (markdown: string) => {
      text = markdown;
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
  const [shown, show] = useState<Shown>({ conflict: null, error: null });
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
      {shown.conflict === null ? null : (
        <div
          role="alert"
          className="mt-3 grid gap-3 rounded-lg border border-line bg-surface p-3"
        >
          <p className="text-[13px] text-ink-muted">
            The description changed while you were editing. Your text is still
            in the editor. The newer version:
          </p>
          <Markdown source={shown.conflict.description} />
          <div className="flex gap-2">
            <Button onClick={sync.takeNewer}>Use the newer version</Button>
            <Button variant="primary" onClick={sync.keepMine}>
              Keep my version
            </Button>
          </div>
        </div>
      )}
      <ErrorAlert error={shown.error} />
    </section>
  );
}
