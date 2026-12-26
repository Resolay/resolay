import type { TimelineItem } from "@resolay/schema";
import { useState, useSyncExternalStore } from "react";
import type { Names } from "../changes.ts";
import {
  elapsed,
  millisecondsSince,
  type StatusTotal,
  statusTotals,
} from "../elapsed.ts";
import type { TaskRowData } from "../task-list.ts";
import { useActorLookup } from "./actor-name.tsx";
import { DetailDisclosure } from "./detail-properties.tsx";
import { WaitingIcon } from "./icons.tsx";
import { everyTenSeconds, shownTime } from "./when.tsx";

type Row = Pick<TaskRowData, "task" | "status">;
type Place = { id?: string; className?: string; inWords?: boolean };

function Since({
  at,
  who,
  waits,
  id,
  className = "",
  inWords = false,
}: Place & {
  at: string;
  who: string;
  waits?: boolean;
}) {
  const shown = useSyncExternalStore(everyTenSeconds, () =>
    elapsed(millisecondsSince(at)),
  );
  const lasting = shown === "now" ? "just now" : `for ${shown}`;
  return (
    <span
      id={id}
      title={`${who} since ${shownTime(at)}`}
      className={`flex pointer-fine:relative pointer-fine:z-10 shrink-0 items-center gap-1 whitespace-nowrap text-xs ${waits ? "text-ink" : "text-ink-muted"} ${className}`}
    >
      {waits && <WaitingIcon />}
      <span aria-hidden>{inWords ? lasting : shown}</span>
      <span className="sr-only">
        {waits === undefined ? `${who} ${lasting}` : `${who}, ${shown}`}
      </span>
    </span>
  );
}

export function heldSince({ task, status }: Row): string | null {
  const closed = status?.type === "completed" || status?.type === "canceled";
  return closed || !task.holderId ? null : (task.holderSince ?? null);
}

export function HolderTime({
  row,
  onlyWaiting = false,
  ...place
}: Place & { row: Row; onlyWaiting?: boolean }) {
  const { task } = row;
  const { actor, name } = useActorLookup()(task.holderId, "a former member");
  const at = heldSince(row);
  const waits = task.isWaiting === true && actor?.kind === "human";
  if (at === null || (onlyWaiting && !waits)) return null;
  const who = `${waits ? "Waits for" : "With"} ${name}`;
  return <Since at={at} who={who} waits={waits} {...place} />;
}

export function StatusTime({ row, ...place }: Place & { row: Row }) {
  const { task, status } = row;
  if (!task.statusSince) return null;
  const who = status?.name ?? "Unknown status";
  return <Since at={task.statusSince} who={who} {...place} />;
}

export function Total({ past, since }: Omit<StatusTotal, "statusId">) {
  const shown = useSyncExternalStore(everyTenSeconds, () =>
    elapsed(past + (since ? millisecondsSince(since) : 0)),
  );
  const words = shown === "now" ? "under 1 min" : shown;
  return <span className="shrink-0 text-ink-muted">{words}</span>;
}

export function TimeInStatus(props: {
  timeline: readonly TimelineItem[];
  names: Names;
}) {
  const [expanded, setExpanded] = useState(false);
  const totals = statusTotals(props.timeline);
  return (
    <DetailDisclosure
      label="Time in status"
      expanded={expanded}
      onToggle={() => setExpanded((wasExpanded) => !wasExpanded)}
    >
      <ul className="grid gap-1 text-[13px]">
        {totals.map((total) => (
          <li key={total.statusId} className="flex justify-between gap-2">
            <span className="min-w-0 wrap-anywhere first-letter:uppercase">
              {props.names.status(total.statusId)}
            </span>
            <Total {...total} />
          </li>
        ))}
      </ul>
    </DetailDisclosure>
  );
}
