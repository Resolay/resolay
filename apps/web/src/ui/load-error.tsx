import { Button } from "./button.tsx";

export function LoadError({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <div role="alert" className="mt-24 grid place-items-center text-center">
      <p className="font-medium">Something went wrong</p>
      <p className="mt-1 text-ink-muted">
        {error instanceof Error ? error.message : "The list could not load."}
      </p>
      <Button className="mt-4" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
