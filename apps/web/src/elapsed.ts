import type { StatusId, TimelineItem } from "@resolay/schema";

export function elapsed(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day" : `${days} days`;
}

export function duration(milliseconds: number): string {
  const shown = elapsed(milliseconds);
  return shown === "now" ? "under 1 min" : shown;
}

export const millisecondsSince = (at: string) =>
  Math.max(Date.now() - Date.parse(at), 0);

export function lastUpdate(
  at: string,
  holder: string | null,
  started: boolean,
): string {
  const age = millisecondsSince(at);
  const quiet = started && age >= 24 * 60 * 60_000;
  if (holder !== null)
    return `no update ${quiet ? "in 24 h" : "yet"}, ${duration(age)} with ${holder}`;
  if (quiet) return `no update in 24 h, last ${elapsed(age)} ago`;
  return `last update ${age < 60_000 ? "just now" : `${elapsed(age)} ago`}`;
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
