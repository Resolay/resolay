import type { TaskDetail, TaskId } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { notifyManager, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { taskQuery } from "../api.ts";
import { usePageCommands } from "../shell/command-host.tsx";
import { composing } from "../shell-keys.ts";
import { Button } from "../ui/button.tsx";
import { useFavorite } from "../ui/favorite-button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { resendWhenConnected } from "../ui/use-online.ts";
import { useTaskWrite } from "./task.tsx";

type Confirmation = { confirmed?: string | undefined; busy?: true };
type Draft = { text: string; base: string; error?: Error } & Confirmation;

const drafts = new Map<TaskId, Draft>();
function warnAboutTitles(event: BeforeUnloadEvent) {
  for (const { text, base, confirmed } of drafts.values())
    if (confirmed != null || text.trim() !== base) event.preventDefault();
}
const watchers = new Set<() => void>();
const watch = (changed: () => void) => {
  window.addEventListener("beforeunload", warnAboutTitles);
  watchers.add(changed);
  return () => watchers.delete(changed);
};
function keep(id: TaskId, draft: Draft | null) {
  if (
    draft &&
    (draft.confirmed != null || draft.error || draft.text !== draft.base)
  )
    drafts.set(id, draft);
  else drafts.delete(id);
  for (const changed of watchers) changed();
}

export function TaskTitle({ task }: { task: TaskDetail }) {
  const { id, title } = task;
  const { star, alert } = useFavorite("task", id);
  const queryClient = useQueryClient();
  const field = useRef<HTMLTextAreaElement>(null);
  const { mutateAsync } = useTaskWrite(task, undefined, false);
  const draft = useSyncExternalStore(watch, () => drafts.get(id));
  const shown = draft?.text ?? title;
  const conflict =
    draft && !draft.busy && ![draft.base, draft.text.trim()].includes(title);
  usePageCommands(task.identifier, () => [
    { id: "rename", label: "Rename task", run: () => field.current?.focus() },
  ]);
  const save = async (base: string, retry?: string) => {
    const current = drafts.get(id);
    const text = retry ?? (current?.text ?? shown).trim();
    const latest = retry == null ? text : (current?.text ?? text);
    const next = { ...current, base, text: latest, confirmed: text };
    if (current?.busy) return keep(id, next);
    if (!text || text === base) return keep(id, { base, text: latest || base });
    keep(id, { ...next, busy: true });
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
        const { text: latest, confirmed } = drafts.get(id) ?? next;
        const ahead = confirmed === text ? undefined : confirmed;
        keep(id, { text: latest, base: text, confirmed: ahead });
        if (ahead != null) void save(text, ahead);
      });
    } catch (caught) {
      const error = resendWhenConnected(caught as Error, () => {
        const waiting = drafts.get(id);
        if (waiting?.error === error) void save(base, waiting.confirmed);
      });
      const { busy: _busy, ...pending } = drafts.get(id) ?? next;
      const ahead = pending.confirmed;
      if (error === caught) delete pending.confirmed;
      keep(id, { ...pending, error });
      if (error === caught && ahead && ahead !== text) void save(base, ahead);
    }
  };
  const leave = () => {
    if (draft && !conflict && (draft.confirmed != null || !draft.error))
      void save(draft.base);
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
          dir="auto"
          ref={field}
          rows={1}
          maxLength={500}
          aria-label="Task title"
          className="resize-none overflow-hidden rounded-md outline-offset-2 hover:bg-hover focus:bg-hover"
          value={shown}
          onChange={({ target }) => {
            const text = target.value.replace(/\s*\n\s*/g, " ");
            const current =
              draft?.confirmed != null ? draft : { base: draft?.base ?? title };
            keep(id, { ...current, text });
          }}
          onBlur={leave}
          onKeyDown={(event) => {
            if (composing(event.nativeEvent)) return;
            if (event.key === "Escape") {
              const text = draft?.confirmed ?? "";
              keep(id, draft?.busy ? { ...draft, text } : null);
            }
            if (event.key !== "Enter") return;
            event.preventDefault();
            if (draft?.error && !conflict) void save(draft.base);
            event.currentTarget.blur();
          }}
        />
      </h1>
      {star}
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
      {alert}
    </>
  );
}
