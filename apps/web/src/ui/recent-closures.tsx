import {
  type ListedTask,
  listTasksRoute,
  type TaskListPage,
} from "@resolay/schema";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { problemMessage } from "../problem-message.ts";
import { mergeInSortOrder } from "../task-list.ts";
import { Button } from "./button.tsx";
import { LoadingRows } from "./loading-rows.tsx";
import { row, rows } from "./section.tsx";
import { useOnline } from "./use-online.ts";
import { When } from "./when.tsx";

const day = 86_400_000;
const closedAt = (t: ListedTask) => t.completedAt ?? t.canceledAt;
const inWindow = (t: ListedTask, start: number) => {
  const at = closedAt(t);
  return at !== null && Date.parse(at) >= start;
};

export const recentClosures = (pages: readonly TaskListPage[], start: number) =>
  mergeInSortOrder(
    [pages.flatMap((p) => p.data.filter((t) => inWindow(t, start)))],
    "-finishedAt",
  );

export const nextClosuresCursor = (page: TaskListPage, start: number) =>
  page.nextCursor && page.data.every((t) => inWindow(t, start))
    ? page.nextCursor
    : undefined;

export function RecentClosures({ id }: { id: string }) {
  const online = useOnline();
  const [win, setWin] = useState(() => ({ start: Date.now() - day, run: 0 }));
  const query = useInfiniteQuery({
    queryKey: ["recent-closures", win.run],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam: cursor, signal }) =>
      api.request(listTasksRoute, {
        query: {
          open: "false",
          archived: "false",
          sort: "-finishedAt",
          limit: 50,
          cursor,
        },
        signal,
      }),
    getNextPageParam: (page) => nextClosuresCursor(page, win.start),
    enabled: online,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const tasks = recentClosures(query.data?.pages ?? [], win.start);
  const focusAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    const i = focusAt.current;
    if (i === null || query.isFetchingNextPage) return;
    focusAt.current = null;
    if (tasks[i]) document.getElementById(`closed-${tasks[i].id}`)?.focus();
  }, [tasks, query.isFetchingNextPage]);
  const refresh = () => {
    if (!online || query.isFetching) return;
    focusAt.current = null;
    setWin(({ run }) => ({ start: Date.now() - day, run: run + 1 }));
  };
  const loadMore = () => {
    if (!online || query.isFetching) return;
    focusAt.current = tasks.length;
    void query.fetchNextPage();
  };
  const err =
    query.error instanceof Error
      ? problemMessage(query.error)
      : "Could not load closed tasks.";
  const empty = "Nothing closed in the last 24 hours";
  const status =
    !query.isSuccess || query.isFetching
      ? ""
      : tasks.length
        ? `${tasks.length} ${tasks.length === 1 ? "task" : "tasks"} closed in the last 24 hours`
        : empty;
  return (
    <section
      id={id}
      aria-label="Closed in the last 24 hours"
      className="mt-3 mb-4 space-y-2 px-2"
    >
      <p role="status" className="sr-only">
        {status}
      </p>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-ink-muted">
        <span>All visible teams</span>
        <div className="flex items-center gap-3">
          <Link
            to="/activity"
            search={{ teams: "all", kind: "status" }}
            className="underline"
          >
            All status changes
          </Link>
          <Button
            variant="ghost"
            disabled={!online || query.isFetching}
            onClick={refresh}
          >
            Refresh
          </Button>
        </div>
      </div>
      {!online && !query.data ? (
        <p className="text-sm text-ink-muted">Not available offline</p>
      ) : query.isPending ? (
        <LoadingRows />
      ) : query.isSuccess && !tasks.length ? (
        <p className="text-sm text-ink-muted">{empty}</p>
      ) : (
        tasks.length > 0 && (
          <ul className={rows}>
            {tasks.map((t) => {
              const at = closedAt(t);
              return (
                at && (
                  <li
                    key={t.id}
                    className={`${row} flex-wrap gap-y-1 hover:bg-hover sm:flex-nowrap`}
                  >
                    <Link
                      id={`closed-${t.id}`}
                      to="/tasks/$identifier"
                      params={{ identifier: t.identifier }}
                      className="flex min-w-0 basis-full items-baseline gap-2 hover:underline focus-visible:underline sm:basis-auto sm:flex-1"
                    >
                      <span className="shrink-0 font-mono text-xs text-ink-muted">
                        {t.identifier}
                      </span>
                      <span className="min-w-0 wrap-anywhere sm:truncate">
                        {t.title}
                      </span>
                    </Link>
                    <span className="flex shrink-0 items-center gap-2 text-xs text-ink-muted">
                      <span>{t.completedAt ? "Completed" : "Canceled"}</span>
                      <When at={at} />
                    </span>
                  </li>
                )
              );
            })}
          </ul>
        )
      )}
      {(query.isError || query.hasNextPage) && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          {query.isError && <p role="alert">{err}</p>}
          <Button
            disabled={!online || query.isFetching}
            onClick={
              query.isLoadingError ? () => void query.refetch() : loadMore
            }
          >
            {query.isError
              ? "Try again"
              : query.isFetchingNextPage
                ? "Loading…"
                : "Show more"}
          </Button>
        </div>
      )}
    </section>
  );
}
