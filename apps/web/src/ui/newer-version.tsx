import { Suspense, useLayoutEffect, useRef, useState } from "react";
import { Button } from "./button.tsx";
import { LoadedView } from "./markdown.tsx";

export function NewerVersion({
  of,
  source,
  followChanges = false,
  blank = false,
  plain = false,
  onUse,
  onKeep,
}: {
  of: string;
  source: string;
  followChanges?: boolean;
  blank?: boolean;
  plain?: boolean;
  onUse: () => void;
  onKeep: () => void;
}) {
  const alert = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState({ source, changes: 0 });
  if (followChanges && shown.source !== source)
    setShown({ source, changes: shown.changes + 1 });
  const previous = useRef(shown.changes);
  const hadFocus = alert.current?.contains(document.activeElement);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (
      previous.current !== shown.changes &&
      hadFocus &&
      (focused === document.body || alert.current?.contains(focused))
    )
      alert.current?.focus({ preventScroll: true });
    previous.current = shown.changes;
  }, [hadFocus, shown.changes]);
  return (
    <div
      ref={alert}
      role="alert"
      tabIndex={-1}
      className="mt-3 grid gap-3 wrap-anywhere rounded-lg border border-line bg-surface p-3"
    >
      <p key={shown.changes} className="text-[13px] text-ink-muted">
        The {of} changed {shown.changes > 0 && "again "}while you were editing.
        Your text is still in the editor. The newer version:
      </p>
      <Suspense fallback={<p className="whitespace-pre-wrap">{source}</p>}>
        {plain ? (
          <p className="whitespace-pre-wrap">{source}</p>
        ) : (
          <LoadedView source={source} />
        )}
      </Suspense>
      <div key={shown.changes} className="flex flex-wrap gap-2">
        <Button onClick={onUse}>Use the newer version</Button>
        <Button variant="primary" disabled={blank} onClick={onKeep}>
          Keep my version
        </Button>
      </div>
    </div>
  );
}
