import { isProblem } from "@resolay/sdk";
import {
  type ErrorComponentProps,
  Link,
  useRouter,
} from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { problemMessage } from "../problem-message.ts";
import { SettingsChunkMissing } from "../settings-chunk.tsx";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { useOnline } from "../ui/use-online.ts";
import { NotFound } from "./not-found.tsx";

export function RouteError({ error }: ErrorComponentProps) {
  const router = useRouter();
  const retry = () =>
    error instanceof SettingsChunkMissing
      ? location.reload()
      : void router.invalidate();
  if (!useOnline() && location.pathname.startsWith("/teams/"))
    return <LoadError error={error} onRetry={retry} />;
  if (isProblem(error, "not-found")) return <NotFound />;
  return (
    <div
      role="alert"
      className="grid place-items-center px-6 py-24 text-center"
    >
      <h1 className="text-base font-semibold">Something went wrong</h1>
      <p className="mt-1 text-ink-muted">
        {error instanceof Error
          ? problemMessage(error)
          : "The page could not load."}
      </p>
      <Button className="mt-4" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

export function TaskRouteError(props: ErrorComponentProps) {
  const reload = useRouter().invalidate;
  const online = useOnline();
  const [retry, setRetry] = useState(!online);
  if (!online && !retry) setRetry(true);
  useEffect(() => void (online && retry && reload()), [online, retry, reload]);
  if (online && !retry) return <RouteError {...props} />;
  return (
    <EmptyState title="This task isn't available offline">
      <Link to="/my-tasks/assigned" className="underline">
        Back to My tasks
      </Link>
    </EmptyState>
  );
}

export function Pending() {
  return <div className="px-6 py-24 text-center text-ink-muted">Loading…</div>;
}
