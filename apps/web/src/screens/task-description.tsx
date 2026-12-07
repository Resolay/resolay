import { type TaskDetail, updateTaskRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useRef, useState } from "react";
import { api, taskQuery } from "../api.ts";
import {
  type DescriptionDraft,
  keepMine,
  pendingSave,
  preconditionFailed,
  receiveSnapshot,
  type Save,
  type Snapshot,
  startDraft,
  takeNewer,
} from "../description-draft.ts";
import { parseMarkdown, serializeMarkdown } from "../markdown/format.ts";
import { Button } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import {
  Markdown,
  MarkdownEditor,
  type MarkdownEditorHandle,
  type MentionSource,
} from "../ui/markdown.tsx";

const normalize = (markdown: string) =>
  serializeMarkdown(parseMarkdown(markdown));

const snapshotOf = ({ version, description }: Snapshot): Snapshot => ({
  version,
  description,
});

const idleBeforeSave = 1000;

type Shown = { conflict: Snapshot | null; error: Error | null };

function descriptionSync({
  identifier,
  initial,
  editor,
  queryClient,
  show,
}: {
  identifier: string;
  initial: Snapshot;
  editor: RefObject<MarkdownEditorHandle | null>;
  queryClient: QueryClient;
  show: (shown: Shown) => void;
}) {
  let draft = startDraft(initial, normalize);
  let text = normalize(initial.description);
  let latest = initial;
  let saving = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let error: Error | null = null;

  const settle = (next: DescriptionDraft) => {
    draft = next;
    show({ conflict: draft.conflict, error });
  };
  const replaceEditor = (markdown: string) => {
    editor.current?.setMarkdown(markdown);
    text = normalize(markdown);
  };
  const receive = (snapshot: Snapshot) => {
    latest = snapshot;
    if (saving) return;
    const outcome = receiveSnapshot(draft, snapshot, text, normalize);
    if (outcome.kind === "replace-editor") replaceEditor(outcome.markdown);
    settle(outcome.draft);
  };
  const send = async (save: Save): Promise<DescriptionDraft> => {
    try {
      const { task } = await api.request(updateTaskRoute, {
        params: { ref: identifier },
        headers: { "if-match": save.ifMatch },
        body: { description: save.description },
      });
      void queryClient.invalidateQueries({ queryKey: ["tasks", identifier] });
      return startDraft(snapshotOf(task), normalize);
    } catch (caught) {
      if (!isProblem(caught, "precondition-failed")) throw caught;
      const fresh = await queryClient.fetchQuery({
        ...taskQuery(identifier),
        staleTime: 0,
      });
      return preconditionFailed(draft, snapshotOf(fresh), text, normalize);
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
      settle(draft);
      return;
    } finally {
      saving = false;
    }
    receive(latest);
    await flush();
  };
  return {
    receive,
    flush,
    edited: (markdown: string) => {
      text = markdown;
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), idleBeforeSave);
    },
    keepMine: () => {
      settle(keepMine(draft));
      void flush();
    },
    takeNewer: () => {
      if (draft.conflict !== null) replaceEditor(draft.conflict.description);
      settle(takeNewer(draft, normalize));
    },
  };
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
  const [sync] = useState(() =>
    descriptionSync({
      identifier: task.identifier,
      initial: snapshotOf(task),
      editor,
      queryClient,
      show,
    }),
  );
  const { version, description } = task;

  useEffect(() => {
    sync.receive({ version, description });
  }, [sync, version, description]);

  useEffect(() => () => void sync.flush(), [sync]);

  return (
    <section aria-label="Description" className="mt-4">
      <MarkdownEditor
        ref={editor}
        label={{ "aria-label": "Description" }}
        variant="bare"
        defaultValue={task.description}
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
