import { Suspense } from "react";
import { Button } from "./button.tsx";
import { LoadedView } from "./markdown.tsx";

export function NewerVersion({
  of,
  source,
  blank = false,
  plain = false,
  onUse,
  onKeep,
}: {
  of: string;
  source: string;
  blank?: boolean;
  plain?: boolean;
  onUse: () => void;
  onKeep: () => void;
}) {
  return (
    <div
      role="alert"
      className="mt-3 grid gap-3 wrap-anywhere rounded-lg border border-line bg-surface p-3"
    >
      <p className="text-[13px] text-ink-muted">
        The {of} changed while you were editing. Your text is still in the
        editor. The newer version:
      </p>
      <Suspense fallback={<p className="whitespace-pre-wrap">{source}</p>}>
        {plain ? (
          <p className="whitespace-pre-wrap">{source}</p>
        ) : (
          <LoadedView source={source} />
        )}
      </Suspense>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onUse}>Use the newer version</Button>
        <Button variant="primary" disabled={blank} onClick={onKeep}>
          Keep my version
        </Button>
      </div>
    </div>
  );
}
