import type { TaskDetail, TaskId } from "@resolay/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { usePageCommands } from "../shell/command-host.tsx";
import { composing } from "../shell-keys.ts";
import { Button } from "../ui/button.tsx";
import { useFavorite } from "../ui/favorite-button.tsx";
import { FormAlert } from "../ui/form-alert.tsx";
import { forgetText, sendText, useUnsent } from "../unsent.ts";

type Draft = { text: string; over: string[] };

const drafts = new Map<TaskId, Draft>();
function warnAboutTitles(event: BeforeUnloadEvent) {
  for (const { text, over } of drafts.values())
    if (!over.includes(text.trim())) event.preventDefault();
}
const watchers = new Set<() => void>();
const watch = (changed: () => void) => {
  window.addEventListener("beforeunload", warnAboutTitles);
  watchers.add(changed);
  return () => watchers.delete(changed);
};
function keep(id: TaskId, draft: Draft | null) {
  if (draft) drafts.set(id, draft);
  else drafts.delete(id);
  for (const changed of watchers) changed();
}

export function TaskTitle({ task }: { task: TaskDetail }) {
  const { id, title, identifier } = task;
  const queryClient = useQueryClient();
  const field = useRef<HTMLTextAreaElement>(null);
  const slot = `${id}/title`;
  const unsent = useUnsent().find((each) => each.slot === slot);
  const stopped = unsent?.state === "stopped";
  const draft = useSyncExternalStore(watch, () => drafts.get(id));
  const shown = draft?.text ?? unsent?.text ?? title;
  const over = (stopped ? unsent.over : draft?.over) ?? [unsent?.text ?? title];
  const edited = draft && !(unsent && draft.over.includes(unsent.text));
  const conflict =
    (unsent ? stopped : draft) && ![...over, shown.trim()].includes(title);
  usePageCommands(identifier, () => [
    {
      id: "rename",
      label: "Rename task",
      worksOffline: true,
      run: () => field.current?.focus(),
    },
  ]);
  const { star, alert } = useFavorite("task", id);
  const save = (over: string[]) => {
    const text = shown.trim();
    keep(id, null);
    if (!text || (!unsent && text === title)) return;
    const confirmed = { slot, taskId: id, identifier, text, over };
    void sendText(queryClient, { kind: "title", ...confirmed });
  };
  const giveUp = () => {
    keep(id, null);
    forgetText(slot);
  };
  const leave = () => {
    if (draft && !conflict) save(over);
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
            keep(id, { text, over });
          }}
          onBlur={leave}
          onKeyDown={(event) => {
            if (composing(event.nativeEvent)) return;
            if (event.key === "Escape")
              if (unsent?.state && !unsent.running && !draft) giveUp();
              else keep(id, null);
            if (event.key !== "Enter") return;
            event.preventDefault();
            if (stopped && !draft && !conflict) save(over);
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
            <Button onClick={giveUp}>Use the newer title</Button>
            <Button variant="primary" onClick={() => save([title])}>
              Keep my title
            </Button>
          </div>
        </FormAlert>
      ) : (
        unsent?.problem &&
        !(stopped && edited) && <FormAlert>{unsent.problem}</FormAlert>
      )}
      {alert}
    </>
  );
}
