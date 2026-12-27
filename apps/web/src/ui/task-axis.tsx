import { useQueries } from "@tanstack/react-query";
import { useRef, useState } from "react";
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
}: Parameters<typeof TaskList>[0] & { onList: () => void }) {
  const [days, setDays] = useState<AxisDays>(7);
  const [asked, setAsked] = useState(pageSize);
  const selected = useSelectedIds();
  const region = useRef<HTMLDivElement>(null);
  const online = useOnline();
  const all = groups.flatMap((group) => group.rows);
  const first = all.slice(0, asked);
  const rest = all.slice(asked);
  const kept = rest.filter(({ task }) => selected[0]?.has(task.id));
  const rows = new Set([...first, ...kept]);
  const ids = [...rows].map(({ task }) => task.id);
  const reads = useQueries({
    queries: ids.map((id) => ({
      ...taskSpansQuery(id, days),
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
  const spans = new Map(ids.map((id, n) => [id, reads[n]?.data]));
  const failed = reads.filter((read) => read.isError);
  const error = failed[0]?.error;
  const shown = groups.map((group) => {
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
          onChoose={setDays}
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
          <Button onClick={showMore}>Show more</Button>
          <span role="status" className="text-ink-muted text-xs">
            {rows.size} of {all.length} tasks
          </span>
        </div>
      )}
    </div>
  );
}
