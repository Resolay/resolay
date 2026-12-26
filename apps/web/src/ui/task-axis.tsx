import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { type SpanFilter, taskSpansQuery } from "../api.ts";
import type { AxisDays } from "../task-axis.ts";
import { Button } from "./button.tsx";
import { Segments } from "./display-menu.tsx";
import { EmptyState } from "./empty-state.tsx";
import { ErrorAlert } from "./form-alert.tsx";
import { LoadError } from "./load-error.tsx";
import { LoadingRows } from "./loading-rows.tsx";
import { Legend } from "./row-spans.tsx";
import { TaskList } from "./task-views.tsx";
import { useOnline } from "./use-online.ts";

const pageSize = 50;
const dayChoices = [
  { value: 7, label: "7 days" },
  { value: 30, label: "30 days" },
] as const;

export function TaskAxis({
  filter,
  groups,
  presentation,
  onList,
}: Parameters<typeof TaskList>[0] & {
  filter: SpanFilter;
  onList: () => void;
}) {
  const [days, setDays] = useState<AxisDays>(7);
  const [asked, setAsked] = useState(pageSize);
  const region = useRef<HTMLDivElement>(null);
  const shownBefore = useRef<ReadonlySet<string>>(null);
  const online = useOnline();
  const query = useInfiniteQuery({
    ...taskSpansQuery(filter, days),
    enabled: online,
  });
  const { data, error, isFetching, hasNextPage, fetchNextPage } = query;
  const read = data?.pages.flatMap((page) => page.data) ?? [];
  const spans = new Map(read.map(({ taskId, spans }) => [taskId, spans]));
  const loaded = groups.map((group) => {
    const rows = group.rows.filter(({ task }) => spans.has(task.id));
    const [shown, all] = [rows.length, group.rows.length];
    return { ...group, rows, count: shown < all ? `${shown} of ${all}` : all };
  });
  const rows = loaded.flatMap((group) => group.rows);
  const listed = groups.flatMap((group) => group.rows).length;
  const hasMore = hasNextPage && rows.length < listed;
  const isReading = hasMore && rows.length < asked && !error;
  useEffect(() => {
    if (isReading && online && !isFetching) void fetchNextPage();
  });
  useLayoutEffect(() => {
    const before = shownBefore.current;
    if (!before || isReading || isFetching) return;
    shownBefore.current = null;
    const added = rows.find(({ task }) => !before.has(task.id))?.task.id;
    const link = region.current?.querySelector(`[data-row="${added}"]`);
    if (link instanceof HTMLElement) link.focus();
  });
  if (!online)
    return (
      <EmptyState
        title="The timeline needs a connection."
        action={<Button onClick={onList}>Show the list</Button>}
      />
    );
  const showMore = () => {
    shownBefore.current = new Set(rows.map(({ task }) => task.id));
    setAsked(rows.length + pageSize);
    if (!isFetching) void fetchNextPage();
  };
  const hidden = { fieldLabels: false, fieldTimeInStatus: false };
  const fields = { ...presentation.fields, ...hidden };
  return (
    <div ref={region}>
      <div className="mt-4 flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
        <Legend />
        <Segments
          label="Time shown"
          value={days}
          choices={dayChoices}
          onChoose={setDays}
        />
      </div>
      {error && !data ? (
        <LoadError error={error} onRetry={() => void query.refetch()} />
      ) : !data || (isReading && rows.length === 0) ? (
        <LoadingRows />
      ) : (
        <TaskList
          groups={loaded}
          presentation={{ ...presentation, fields, axis: { days, spans } }}
        />
      )}
      {data && hasMore && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <ErrorAlert error={query.isFetchNextPageError ? error : null} />
          <Button aria-disabled={isReading} onClick={showMore}>
            {isReading ? "Loading more…" : "Show more"}
          </Button>
          <span role="status" className="text-ink-muted text-xs">
            {rows.length} of {listed} tasks
          </span>
        </div>
      )}
    </div>
  );
}
