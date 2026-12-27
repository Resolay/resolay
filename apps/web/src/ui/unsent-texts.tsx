import { useQueryClient } from "@tanstack/react-query";
import { forgetText, sendText, type Unsent } from "../unsent.ts";
import { Button } from "./button.tsx";
import { CopyButton } from "./copy-button.tsx";

export function UnsentTexts({ texts }: { texts: readonly Unsent[] }) {
  const queryClient = useQueryClient();
  return texts.map(({ state, problem, running, ...unsent }) => (
    <section
      key={unsent.id}
      aria-label={`Unsent ${unsent.kind}`}
      className="mt-3 grid gap-2 rounded-lg border border-line border-dashed px-3 py-2.5 text-left text-[13px]"
    >
      <p className="whitespace-pre-wrap wrap-anywhere">{unsent.text}</p>
      <p role={state === "stopped" ? "alert" : undefined}>{problem}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <CopyButton label={`Copy unsent ${unsent.kind}`} value={unsent.text} />
        <Button disabled={running} onClick={() => forgetText(unsent.id)}>
          Discard
        </Button>
        {state === "stopped" && (
          <Button onClick={() => void sendText(queryClient, unsent)}>
            Send again
          </Button>
        )}
      </div>
    </section>
  ));
}
