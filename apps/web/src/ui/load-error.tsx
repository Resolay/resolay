import { problemMessage } from "../problem-message.ts";
import { Button } from "./button.tsx";
import { EmptyState } from "./empty-state.tsx";
import { useOnline } from "./use-online.ts";

export function LoadError({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  const again = <Button onClick={onRetry}>Try again</Button>;
  if (!useOnline())
    return <EmptyState title="Not available offline" action={again} />;
  return (
    <div role="alert" className="mt-24 grid place-items-center text-center">
      <p className="font-medium">Something went wrong</p>
      <p className="mt-1 text-ink-muted">
        {error instanceof Error
          ? problemMessage(error)
          : "The list could not load."}
      </p>
      <Button className="mt-4" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
