import type {
  ActorId,
  StatusId,
  StatusType,
  TimelineItem,
} from "@resolay/schema";
import { useContext, useState, useSyncExternalStore } from "react";
import type { Names } from "../changes.ts";
import {
  duration,
  elapsed,
  isQuietUpdate,
  lastUpdate,
  millisecondsSince,
  type StatusTotal,
  statusTotals,
} from "../elapsed.ts";
import type { TaskRowData } from "../task-list.ts";
import { RowActorLookup, useActorLookup } from "./actor-name.tsx";
import { DetailDisclosure } from "./detail-properties.tsx";
import { WaitingIcon } from "./icons.tsx";
import { everyTenSeconds } from "./when.tsx";

type Row = Pick<TaskRowData, "task" | "status">;
type Place = { id?: string; className?: string; inWords?: boolean };

export const startFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function Since({
  at,
  who,
  spoken,
  waits = "",
  id,
  className = "",
  inWords = false,
}: Place & {
  at: string;
  who: string;
  spoken: string;
  waits?: string;
}) {
  const shown = useSyncExternalStore(everyTenSeconds, () =>
    elapsed(millisecondsSince(at)),
  );
  const since = `since ${startFormat.format(new Date(at))}${waits && waits !== who ? `. ${waits}` : ""}`;
  const lasting = shown === "now" ? "just now" : `for ${shown}`;
  return (
    <span
      id={id}
      title={`${who} ${since}`}
      className={`relative z-10 flex shrink-0 pointer-coarse:pointer-events-none items-center gap-1 whitespace-nowrap text-xs ${waits ? "text-ink" : "text-ink-muted"} ${className}`}
    >
      {waits && <WaitingIcon />}
      <span aria-hidden={!inWords}>{inWords ? lasting : shown}</span>
      <span className="sr-only">{inWords ? waits : `${spoken} ${since}`}</span>
    </span>
  );
}

export const isClosed = (type: StatusType | null | undefined) =>
  type === "completed" || type === "canceled";

export function heldSince({ task, status }: Row): string | null {
  return isClosed(status?.type) || !task.holderId
    ? null
    : (task.holderSince ?? null);
}

const holderWordsOf =
  (lookup: ReturnType<typeof useActorLookup>) =>
  (holderId: ActorId | null, isWaiting = false) => {
    const { actor, name } = lookup(holderId, "a former member");
    const waits = isWaiting && actor?.kind === "human" && `Waits for ${name}`;
    return { kind: actor?.kind, who: `With ${name}`, waits: waits || "" };
  };

export const useHolderWords = () => holderWordsOf(useActorLookup());

function showHolderTime(
  words: ReturnType<typeof holderWordsOf>,
  {
    row,
    onlyWaiting = false,
    ...place
  }: Place & { row: Row; onlyWaiting?: boolean },
) {
  const { who, waits } = words(row.task.holderId, row.task.isWaiting);
  const held = heldSince(row);
  const at = (waits && row.task.waitingSince) || held;
  if (at === null || (onlyWaiting && !waits)) return null;
  if (at !== held)
    return <Since {...place} {...{ at, who: waits, spoken: waits, waits }} />;
  return (
    <Since
      {...place}
      {...{ at, who, spoken: onlyWaiting ? who : "Held", waits }}
    />
  );
}

export const HolderTime = (props: Parameters<typeof showHolderTime>[1]) =>
  showHolderTime(useHolderWords(), props);

export const ShownHolderTime = (props: Parameters<typeof showHolderTime>[1]) =>
  showHolderTime(holderWordsOf(useContext(RowActorLookup)), props);

export function LastUpdate({ row, id, className = "" }: Place & { row: Row }) {
  const { holderId, holderActedAt } = row.task;
  const { name } = useContext(RowActorLookup)(holderId, "a former member");
  const at = holderActedAt ?? heldSince(row);
  const started = row.status?.type === "started";
  const words = useSyncExternalStore(everyTenSeconds, () =>
    at ? lastUpdate(at, holderActedAt ? null : name, started) : "",
  );
  const quiet = useSyncExternalStore(everyTenSeconds, () =>
    at ? isQuietUpdate(at, started) : false,
  );
  return (
    <span
      id={id}
      title={at ? startFormat.format(new Date(at)) : undefined}
      className={`relative z-10 min-w-0 pointer-coarse:pointer-events-none truncate text-xs ${quiet ? "text-danger" : "text-ink-muted"} ${className}`}
    >
      {words}
    </span>
  );
}

export function StatusTime({ row, ...place }: Place & { row: Row }) {
  const { task, status } = row;
  if (!task.statusSince) return null;
  const who = status?.name ?? "Unknown status";
  const spoken = "In this status";
  return <Since {...place} {...{ at: task.statusSince, who, spoken }} />;
}

export function Total({ past, since }: Omit<StatusTotal, "statusId">) {
  const shown = useSyncExternalStore(everyTenSeconds, () =>
    duration(past + (since ? millisecondsSince(since) : 0)),
  );
  return <span className="shrink-0 text-ink-muted">{shown}</span>;
}

export type StatusNames = Names & {
  knownStatus: (id: StatusId) => string | undefined;
};

export function TimeInStatus(props: {
  timeline: readonly TimelineItem[];
  names: StatusNames;
}) {
  const [expanded, setExpanded] = useState(false);
  const { status, knownStatus } = props.names;
  const totals = statusTotals(props.timeline, (id) => knownStatus(id) ?? id);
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
              {status(total.statusId)}
            </span>
            <Total {...total} />
          </li>
        ))}
      </ul>
    </DetailDisclosure>
  );
}
