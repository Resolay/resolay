import type { TaskDetail } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { usePageCommands } from "../shell/command-host.tsx";
import { composing } from "../shell-keys.ts";
import { Button } from "../ui/button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { useTaskWrite } from "./task.tsx";

type Draft = { text: string; known: string[]; error?: Error };

export function TaskTitle({ task }: { task: TaskDetail }) {
  const { title } = task;
  const field = useRef<HTMLTextAreaElement>(null);
  const write = useTaskWrite(task);
  const [draft, setDraft] = useState<Draft | null>(null);
  const shown = draft?.text ?? title;
  const conflict = draft && title !== shown && !draft.known.includes(title);
  usePageCommands(task.identifier, () => [
    { id: "rename", label: "Rename task", run: () => field.current?.focus() },
  ]);
  const send = (text: string, known: string[], again = false) =>
    write.mutate(
      (seen) => {
        if (!known.includes(seen.title))
          throw new Error("The title changed while you were editing.");
        return { title: text };
      },
      {
        onSuccess: () =>
          setDraft((now) => (now?.text.trim() === text ? null : now)),
        onError: (error) => {
          if (!again && isProblem(error, "precondition-failed"))
            send(text, known, true);
          else setDraft((now) => now && { ...now, error });
        },
      },
    );
  const save = (base: string[]) => {
    const text = shown.trim();
    if (text === "" || text === title) return setDraft(null);
    const known = [...base, text];
    setDraft({ text, known });
    send(text, known);
  };
  const leave = () => {
    if (draft && !conflict) save(draft.known);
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
            setDraft({ known: draft?.known ?? [title], text });
          }}
          onBlur={leave}
          onKeyDown={(event) => {
            if (composing(event.nativeEvent)) return;
            if (event.key === "Escape") setDraft(null);
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.currentTarget.blur();
          }}
        />
      </h1>
      {conflict ? (
        <FormAlert>
          The title changed while you were editing. Your text is still in the
          title. The newer title: {title}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button onClick={() => setDraft(null)}>Use the newer title</Button>
            <Button variant="primary" onClick={() => save([title])}>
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
