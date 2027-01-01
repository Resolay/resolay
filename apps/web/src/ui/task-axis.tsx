import { useQueries } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { taskSpansQuery } from "../api.ts";
import { problemMessage } from "../problem-message.ts";
import type { AxisDays } from "../task-axis.ts";
import { Button } from "./button.tsx";
import { Segments } from "./display-menu.tsx";
import { EmptyState } from "./empty-state.tsx";
import { FormAlert } from "./form-alert.tsx";
import { Legend } from "./row-spans.tsx";
import { TaskList } from "./task-views.tsx";
import { useOnline } from "./use-online.ts";
import { rowsAround } from "./use-row-navigation.ts";
import { useSelectedIds } from "./use-task-selection.ts";

const pageSize = 50;
const dayChoices = [
  { value: 7, label: "7 days" },
  { value: 30, label: "30 days" },
] as const;

export function TaskAxis({
  groups,
  presentation,
  empty,
  onList,
  byAgent,
}: Parameters<typeof TaskList>[0] & {
  onList: () => void;
  byAgent?: { days: AxisDays; onChoose: (days: AxisDays) => void };
}) {
  const [local, setDays] = useState<AxisDays>(7);
  const days = byAgent?.days ?? local;
  const [asked, setAsked] = useState(pageSize);
  const selected = useSelectedIds();
  const region = useRef<HTMLDivElement>(null);
  const keepFocus = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (document.activeElement !== button) return;
      queueMicrotask(() => {
        if (document.activeElement === document.body)
          rowsAround(region.current).at(-1)?.focus({ preventScroll: true });
      });
    };
  }, []);
  const online = useOnline();
  const all = groups.flatMap((group) => group.rows);
  const limit = byAgent ? all.length : asked;
  const first = all.slice(0, limit);
  const rest = all.slice(limit);
  const kept = rest.filter(({ task }) => selected[0]?.has(task.id));
  const rows = new Set([...first, ...kept]);
  const tasks = [...rows].map(({ task }) => task);
  const reads = useQueries({
    queries: tasks.map((task) => ({
      ...taskSpansQuery(task, days, !!byAgent),
      enabled: online,
    })),
  });
  if (!online)
    return (
      <EmptyState
        title="The timeline needs a connection."
        action={<Button onClick={onList}>Show the list</Button>}
      />
    );
  const spans = new Map(
    tasks.map(({ id }, n) => [
      id,
      byAgent && reads[n]?.isError ? undefined : reads[n]?.data,
    ]),
  );
  const failed = reads.filter((read) => read.isError);
  const error = failed[0]?.error;
  const shown = groups.map((group) => {
    if (byAgent) return group;
    const own = group.rows.filter((row) => rows.has(row));
    const [some, every] = [own.length, group.rows.length];
    const count = some < every ? `${some} of ${every}` : every;
    return { ...group, rows: own, count };
  });
  const showMore = () => {
    flushSync(() => setAsked(asked + pageSize));
    const next = rest.find((row) => !rows.has(row))?.task.id;
    region.current?.querySelector<HTMLElement>(`[data-row="${next}"]`)?.focus();
  };
  const hidden = { fieldLabels: false, fieldTimeInStatus: false };
  const fields = { ...presentation.fields, ...hidden };
  return (
    <div ref={region} className="group/axis">
      <div className="mt-4 hidden flex-wrap items-center justify-end gap-x-4 gap-y-2 group-has-[[data-task-rows]_li]/axis:flex">
        <Legend />
        <Segments
          label="Time shown"
          value={days}
          choices={dayChoices}
          onChoose={byAgent?.onChoose ?? setDays}
        />
      </div>
      {error && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <FormAlert>
            The times could not be read. {problemMessage(error)}
          </FormAlert>
          <Button onClick={() => failed.forEach((read) => void read.refetch())}>
            Try again
          </Button>
        </div>
      )}
      <TaskList
        groups={shown}
        empty={empty}
        presentation={{ ...presentation, fields, axis: { days, spans } }}
        selected={selected}
      />
      {rows.size < all.length && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button ref={keepFocus} onClick={showMore}>
            Show more
          </Button>
          <span role="status" className="text-ink-muted text-xs">
            {rows.size} of {all.length} tasks
          </span>
        </div>
      )}
    </div>
  );
}
