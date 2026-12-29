import type {
  ListedTask,
  Status,
  StatusId,
  StatusType,
  TimelineItem,
} from "@resolay/schema";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export const quietAfter = 2 * hour;
export const dormantAfter = 7 * day;

export function elapsed(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / minute);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day" : `${days} days`;
}

function quietDuration(milliseconds: number): string {
  const hours = Math.floor(milliseconds / hour);
  if (hours < 24) return `${hours} hours`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day" : `${days} days`;
}

export function duration(milliseconds: number): string {
  const shown = elapsed(milliseconds);
  return shown === "now" ? "under 1 min" : shown;
}

export const millisecondsSince = (at: string) =>
  Math.max(Date.now() - Date.parse(at), 0);

export function isQuietUpdate(at: string, started: boolean): boolean {
  return started && millisecondsSince(at) >= quietAfter;
}

export function lastUpdate(
  at: string,
  holder: string | null,
  started: boolean,
): string {
  const age = millisecondsSince(at);
  if (started && age >= quietAfter)
    return `no update for ${quietDuration(age)}`;
  if (holder !== null) return `no update yet, ${duration(age)} with ${holder}`;
  return `last update ${age < minute ? "just now" : `${elapsed(age)} ago`}`;
}

type HeldRow = {
  task: Pick<ListedTask, "holderId" | "holderActedAt" | "holderSince">;
  status: Pick<Status, "type"> | null;
};

export const isClosed = (type: StatusType | null | undefined) =>
  type === "completed" || type === "canceled";

export function heldSince({ task, status }: HeldRow): string | null {
  return isClosed(status?.type) || !task.holderId
    ? null
    : (task.holderSince ?? null);
}

export function holderActivityAt(row: HeldRow): string | null {
  return row.task.holderActedAt ?? heldSince(row);
}

export function partitionAgentRows<
  Row extends HeldRow & { task: Pick<ListedTask, "id"> },
>(rows: readonly Row[], now: number): { shown: Row[]; dormant: Row[] } {
  const activity = (row: Row) => {
    const at = holderActivityAt(row);
    return at ? Date.parse(at) : 0;
  };
  const quiet: Row[] = [];
  const active: Row[] = [];
  const other: Row[] = [];
  const dormant: Row[] = [];
  for (const row of rows) {
    const started = row.status?.type === "started";
    const at = activity(row);
    const age = at ? Math.max(now - at, 0) : 0;
    if (started && at && age > dormantAfter) dormant.push(row);
    else if (started && at && age >= quietAfter) quiet.push(row);
    else if (started) active.push(row);
    else other.push(row);
  }
  const oldestFirst = (a: Row, b: Row) =>
    activity(a) - activity(b) || a.task.id.localeCompare(b.task.id);
  const newestFirst = (a: Row, b: Row) =>
    activity(b) - activity(a) || a.task.id.localeCompare(b.task.id);
  quiet.sort(oldestFirst);
  active.sort(newestFirst);
  dormant.sort(newestFirst);
  return { shown: [...quiet, ...active, ...other], dormant };
}

export type StatusTotal = {
  statusId: StatusId;
  past: number;
  since: string | null;
};

export function statusTotals(
  timeline: readonly TimelineItem[],
  kindOf: (id: StatusId) => string,
): StatusTotal[] {
  const stays = timeline.flatMap((item) => {
    const statusId = item.kind === "change" && item.change.changes.statusId?.to;
    return statusId ? [{ statusId, at: item.change.createdAt }] : [];
  });
  const totals = new Map<string, StatusTotal>();
  for (const [index, { statusId, at }] of stays.entries()) {
    const kind = kindOf(statusId);
    const left = stays[index + 1]?.at;
    const past =
      (totals.get(kind)?.past ?? 0) +
      (left ? Date.parse(left) - Date.parse(at) : 0);
    totals.set(kind, { statusId, past, since: left ? null : at });
  }
  return [...totals.values()];
}
