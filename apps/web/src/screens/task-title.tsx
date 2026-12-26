import type { TaskDetail, TaskId } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { notifyManager, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { taskQuery } from "../api.ts";
import { usePageCommands } from "../shell/command-host.tsx";
import { composing } from "../shell-keys.ts";
import { Button } from "../ui/button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { resendWhenConnected } from "../ui/use-online.ts";
import { useTaskWrite } from "./task.tsx";

type Draft = { text: string; base: string; saving?: true; error?: Error };

const drafts = new Map<TaskId, Draft>();
window.addEventListener("beforeunload", (event) => {
  if (drafts.size) event.preventDefault();
});
const watchers = new Set<() => void>();
const watch = (changed: () => void) => {
  watchers.add(changed);
  return () => watchers.delete(changed);
};
function keep(id: TaskId, draft: Draft | null) {
  if (draft) drafts.set(id, draft);
  else drafts.delete(id);
  for (const changed of watchers) changed();
}

export function TaskTitle({ task }: { task: TaskDetail }) {
  const { id, title } = task;
  const queryClient = useQueryClient();
  const field = useRef<HTMLTextAreaElement>(null);
  const { mutateAsync } = useTaskWrite(task, undefined, false);
  const draft = useSyncExternalStore(watch, () => drafts.get(id));
  const shown = draft?.text ?? title;
  const conflict =
    draft && !draft.saving && ![draft.base, draft.text.trim()].includes(title);
  usePageCommands(task.identifier, () => [
    { id: "rename", label: "Rename task", run: () => field.current?.focus() },
  ]);
  const save = async (base: string) => {
    if (drafts.get(id)?.saving) return;
    const text = (drafts.get(id)?.text ?? "").trim();
    if (text === "" || text === base) return keep(id, null);
    keep(id, { text: drafts.get(id)?.text ?? text, base, saving: true });
    const send = () =>
      mutateAsync((seen) => {
        if (![base, text].includes(seen.title))
          throw new Error("The title changed while you were editing.");
        return { title: text };
      });
    try {
      await send().catch(async (error) => {
        if (!isProblem(error, "precondition-failed")) throw error;
        await queryClient.fetchQuery(taskQuery(task.identifier));
        await send();
      });
      notifyManager.schedule(() => {
        const latest = drafts.get(id)?.text ?? text;
        keep(id, latest === text ? null : { text: latest, base: text });
        if (latest.trim() && latest.trim() !== text) void save(text);
      });
    } catch (caught) {
      const error = resendWhenConnected(caught as Error, () => {
        if (drafts.get(id)?.error === error) void save(base);
      });
      keep(id, { text: drafts.get(id)?.text ?? text, base, error });
    }
  };
  const leave = () => {
    if (draft && !draft.error && !conflict) void save(draft.base);
  };
  const leaveThePage = useEffectEvent(leave);
  useEffect(() => () => leaveThePage(), []);
  return (
    <>
      <h1
        data-title={`${shown} `}
        className="grid text-xl font-semibold tracking-tight wrap-anywhere *:[grid-area:1/1] after:invisible after:whitespace-pre-wrap after:content-[attr(data-title)] after:[grid-area:1/1]"
      >
        <textarea
          ref={field}
          rows={1}
          maxLength={500}
          aria-label="Task title"
          className="resize-none overflow-hidden rounded-md outline-offset-2 hover:bg-hover focus:bg-hover"
          value={shown}
          onChange={({ target }) => {
            const text = target.value.replace(/\s*\n\s*/g, " ");
            const { error: _error, ...current } = drafts.get(id) ?? {};
            keep(id, { base: title, ...current, text });
          }}
          onBlur={leave}
          onKeyDown={(event) => {
            if (composing(event.nativeEvent)) return;
            if (event.key === "Escape" && !draft?.saving) keep(id, null);
            if (event.key !== "Enter") return;
            event.preventDefault();
            if (draft?.error && !conflict) void save(draft.base);
            event.currentTarget.blur();
          }}
        />
      </h1>
      {conflict ? (
        <FormAlert>
          The title changed while you were editing. Your text is still in the
          title. The newer title: {title}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button onClick={() => keep(id, null)}>Use the newer title</Button>
            <Button variant="primary" onClick={() => save(title)}>
              Keep my title
            </Button>
          </div>
        </FormAlert>
      ) : (
        <ErrorAlert error={draft?.error ?? null} />
      )}
    </>
  );
}
