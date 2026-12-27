import type { ListedTask, TaskListPage } from "@resolay/schema";
import { listTasksRoute } from "@resolay/schema";
import {
  infiniteQueryOptions,
  type QueryClient,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";
import { api } from "../api.ts";
import { problemMessage } from "../problem-message.ts";
import { mergeInSortOrder } from "../task-list.ts";
import { Button } from "./button.tsx";
import { LoadingRows } from "./loading-rows.tsx";
import { row, rows } from "./section.tsx";
import { useOnline } from "./use-online.ts";
import { useReturnFocus } from "./use-return-focus.ts";
import { ShortWhen } from "./when.tsx";

const heading = "Closed in the last 24 hours";
const empty = "Nothing closed in the last 24 hours";
const statusSearch = { teams: "all", kind: "status" } as const;
const rowClass = `${row} flex-wrap gap-y-1 hover:bg-hover sm:flex-nowrap`;
const linkClass =
  "flex min-w-0 basis-full items-baseline gap-2 hover:underline focus-visible:underline sm:basis-auto sm:flex-1";
const monoClass = "shrink-0 font-mono text-xs text-ink-muted";
const titleClass = "min-w-0 wrap-anywhere sm:truncate";
const metaClass = "flex shrink-0 items-center gap-2 text-xs text-ink-muted";
const closedAt = (t: ListedTask) => t.completedAt ?? t.canceledAt;
const inWindow = (t: ListedTask, start: number) =>
  Date.parse(closedAt(t) ?? "") >= start;

export const recentClosures = (pages: readonly TaskListPage[], start: number) =>
  mergeInSortOrder(
    [pages.flatMap((p) => p.data.filter((t) => inWindow(t, start)))],
    "-finishedAt",
  );

export const nextClosuresCursor = (page: TaskListPage, start: number) =>
  page.nextCursor && page.data.every((t) => inWindow(t, start))
    ? page.nextCursor
    : undefined;

const options = infiniteQueryOptions({
  queryKey: ["recent-closures"],
  initialPageParam: undefined as string | undefined,
  queryFn: async ({ pageParam: cursor, signal }) => ({
    ...(await api.request(listTasksRoute, {
      query: {
        open: "false",
        archived: "false",
        sort: "-finishedAt",
        limit: 50,
        cursor,
      },
      signal,
    })),
    start: cursor ? 0 : Date.now() - 86_400_000,
  }),
  getNextPageParam: (p, all) => nextClosuresCursor(p, all[0]?.start ?? 0),
  retry: false,
  staleTime: 600_000,
});

export const forgetClosures = (client: QueryClient) =>
  client.removeQueries({ queryKey: options.queryKey });

const statusOf = (n: number) =>
  n ? `${n} ${n === 1 ? "task" : "tasks"} closed in the last 24 hours` : empty;
const errorOf = (e: unknown) =>
  e instanceof Error ? problemMessage(e) : "Could not load closed tasks.";

export function RecentClosures() {
  const online = useOnline();
  const client = useQueryClient();
  const listRef = useRef<HTMLUListElement>(null);
  const remember = useReturnFocus(listRef);
  const feed = useInfiniteQuery({ ...options, enabled: online });
  const pages = feed.data?.pages ?? [];
  const tasks = recentClosures(pages, pages[0]?.start ?? 0);
  const focusAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (focusAt.current === null || feed.isFetchingNextPage) return;
    const added = tasks[focusAt.current];
    focusAt.current = null;
    if (added) document.getElementById(`closed-${added.id}`)?.focus();
  }, [tasks, feed.isFetchingNextPage]);
  const busy = !online || feed.isFetching;
  const run = (more: boolean) => {
    if (busy) return;
    focusAt.current = more ? tasks.length : null;
    const next = more
      ? feed.fetchNextPage()
      : client.fetchInfiniteQuery({ ...options, pages: 1, staleTime: 0 });
    void next.catch(() => undefined);
  };
  const refresh = () => run(false);
  const more = () => run(!feed.isError || feed.isFetchNextPageError);
  const note =
    !online && !feed.data
      ? "Not available offline"
      : feed.isSuccess && !tasks.length
        ? empty
        : "";
  const action = feed.isError
    ? "Try again"
    : feed.isFetchingNextPage
      ? "Loading…"
      : "Show more";
  return (
    <section
      id="recent-closures"
      aria-label={heading}
      className="mt-3 mb-4 space-y-2"
    >
      <p role="status" className="sr-only">
        {feed.isSuccess && !feed.isFetching ? statusOf(tasks.length) : ""}
      </p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 text-xs text-ink-muted">
        <span className="mr-auto">All visible teams</span>
        <Link to="/activity" search={statusSearch} className="underline">
          All status changes
        </Link>
        <Button variant="ghost" aria-disabled={busy} onClick={refresh}>
          Refresh
        </Button>
      </div>
      {note ? (
        <p className="px-2 text-sm text-ink-muted">{note}</p>
      ) : feed.isPending ? (
        <LoadingRows />
      ) : (
        tasks.length > 0 && (
          <ul ref={listRef} className={rows}>
            {tasks.map((t) => (
              <li key={t.id} className={rowClass}>
                <Link
                  id={`closed-${t.id}`}
                  to="/tasks/$identifier"
                  params={{ identifier: t.identifier }}
                  onClick={(e) => remember(t.identifier, e)}
                  className={linkClass}
                >
                  <span className={monoClass}>{t.identifier}</span>
                  <bdi className={titleClass}>{t.title}</bdi>
                </Link>
                <span className={metaClass}>
                  {t.completedAt ? "Completed" : "Canceled"}
                  <ShortWhen at={closedAt(t) ?? ""} />
                </span>
              </li>
            ))}
          </ul>
        )
      )}
      {(feed.isError || feed.hasNextPage) && (
        <div className="flex flex-wrap items-center gap-3 px-2 text-sm">
          {feed.isError && <p role="alert">{errorOf(feed.error)}</p>}
          <Button aria-disabled={busy} onClick={more}>
            {action}
          </Button>
        </div>
      )}
    </section>
  );
}
