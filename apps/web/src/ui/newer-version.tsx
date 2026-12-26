import { Button } from "./button.tsx";
import { Markdown } from "./markdown.tsx";

export function NewerVersion({
  of,
  source,
  onUse,
  onKeep,
}: {
  of: string;
  source: string;
  onUse: () => void;
  onKeep: () => void;
}) {
  return (
    <div
      role="alert"
      className="mt-3 grid gap-3 rounded-lg border border-line bg-surface p-3"
    >
      <p className="text-[13px] text-ink-muted">
        The {of} changed while you were editing. Your text is still in the
        editor. The newer version:
      </p>
      <Markdown source={source} />
      <div className="flex flex-wrap gap-2">
        <Button onClick={onUse}>Use the newer version</Button>
        <Button variant="primary" onClick={onKeep}>
          Keep my version
        </Button>
      </div>
    </div>
  );
}
