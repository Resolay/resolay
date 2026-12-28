import { isProblem } from "@resolay/sdk";
import {
  type ErrorComponentProps,
  Link,
  useRouter,
} from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { networkFailures } from "../api.ts";
import { problemMessage } from "../problem-message.ts";
import { SettingsChunkError } from "../settings-chunk.tsx";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { useOnline } from "../ui/use-online.ts";
import { NotFound } from "./not-found.tsx";

const settingsTitles = new Map([
  ["account/preferences", "Preferences"],
  ["account/notifications", "Notifications"],
  ["account/security", "Security & access"],
  ["account/api-keys", "API keys"],
  ["admin/workspace", "Workspace"],
  ["admin/members", "Members"],
  ["admin/security", "Security"],
  ["admin/agents", "Agents"],
  ["admin/webhooks", "Webhooks"],
  ["admin/github", "GitHub"],
  ["admin/oauth-clients", "OAuth clients"],
  ["admin/audit-log", "Audit log"],
]);

export function RouteError({ error }: ErrorComponentProps) {
  const router = useRouter();
  const retry = () =>
    error instanceof SettingsChunkError
      ? location.reload()
      : void router.invalidate();
  const online = useOnline();
  const page = /^\/settings\/([^/]+\/[^/]+)/.exec(location.pathname)?.[1];
  const chunk = error instanceof SettingsChunkError;
  const failedConnection = chunk
    ? error.offline
    : error instanceof Error && networkFailures.has(error);
  const title = page && failedConnection ? settingsTitles.get(page) : undefined;
  const tried = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!online || !page || !title || tried.current === page) return;
    tried.current = page;
    if (chunk) location.reload();
    else
      void router.invalidate({ filter: (match) => match.status === "error" });
  }, [chunk, online, page, router, title]);
  if (!online && location.pathname.startsWith("/teams/"))
    return <LoadError error={error} onRetry={retry} />;
  if (isProblem(error, "not-found")) return <NotFound />;
  return (
    <div
      role="alert"
      className="grid place-items-center px-6 py-24 text-center"
    >
      <h1 className="text-base font-semibold">
        {title ?? "Something went wrong"}
      </h1>
      <p className="mt-1 text-ink-muted">
        {title
          ? "This page needs a connection the first time you open it."
          : error instanceof Error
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
