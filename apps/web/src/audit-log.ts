import { ActorId, type AuditEntry, AuditEntryType } from "@resolay/schema";

export type AuditLogSearch = {
  type?: string | undefined;
  actor?: ActorId | undefined;
  from?: string | undefined;
  to?: string | undefined;
  hideSignIns?: true | undefined;
};

export type AuditEntriesQuery = {
  type?: string;
  actorId?: ActorId;
  createdAfter?: string;
  createdBefore?: string;
  hideSignIns?: "true";
};

export function auditTypesOf(list: unknown): AuditEntryType[] {
  if (typeof list !== "string") return [];
  const listed = new Set(list.split(","));
  return AuditEntryType.options.filter((type) => listed.has(type));
}

type CalendarDay = { year: number; monthIndex: number; date: number };

const calendarDayText = /^(\d{4})-(\d{2})-(\d{2})$/;

function localMidnight({ year, monthIndex, date }: CalendarDay): Date {
  const target = new Date(0);
  target.setUTCFullYear(year, monthIndex, date);
  target.setUTCHours(0, 0, 0, 0);
  const local = new Date(0);
  local.setHours(0, 0, 0, 0);
  local.setFullYear(year, monthIndex, date);
  if (
    local.getFullYear() === target.getUTCFullYear() &&
    local.getMonth() === target.getUTCMonth() &&
    local.getDate() === target.getUTCDate() &&
    local.getHours() === 0 &&
    local.getMinutes() === 0 &&
    local.getSeconds() === 0 &&
    local.getMilliseconds() === 0
  )
    return local;
  const day = (instant: number) => {
    const local = new Date(instant);
    const value = new Date(0);
    value.setUTCFullYear(
      local.getFullYear(),
      local.getMonth(),
      local.getDate(),
    );
    value.setUTCHours(0, 0, 0, 0);
    return value.getTime();
  };
  let low = target.getTime() - 2 * 86_400_000;
  let high = target.getTime() + 2 * 86_400_000;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (day(middle) < target.getTime()) low = middle;
    else high = middle;
  }
  return new Date(high);
}

function calendarDayOf(text: unknown): CalendarDay | null {
  if (typeof text !== "string") return null;
  const match = calendarDayText.exec(text);
  if (match === null) return null;
  const day = {
    year: Number(match[1]),
    monthIndex: Number(match[2]) - 1,
    date: Number(match[3]),
  };
  const midnight = new Date(0);
  midnight.setUTCFullYear(day.year, day.monthIndex, day.date);
  return day.year >= 1 &&
    midnight.getUTCFullYear() === day.year &&
    midnight.getUTCMonth() === day.monthIndex &&
    midnight.getUTCDate() === day.date
    ? day
    : null;
}

function isCalendarDay(value: unknown): value is string {
  return calendarDayOf(value) !== null;
}

export function auditLogSearchOf(
  search: Record<string, unknown>,
): AuditLogSearch {
  const types = auditTypesOf(search.type);
  return {
    type: types.length > 0 ? types.join(",") : undefined,
    actor: ActorId.safeParse(
      typeof search.actor === "string"
        ? search.actor.toLowerCase()
        : search.actor,
    ).data,
    from: isCalendarDay(search.from) ? search.from : undefined,
    to: isCalendarDay(search.to) ? search.to : undefined,
    hideSignIns:
      search.hideSignIns === true || search.hideSignIns === "true"
        ? true
        : undefined,
  };
}

export function hasAuditLogFilter(search: AuditLogSearch): boolean {
  return Object.values(auditLogSearchOf(search)).some(
    (filter) => filter !== undefined,
  );
}

function hasFourDigitUtcYear(instant: Date): boolean {
  const year = instant.getUTCFullYear();
  return year >= 1 && year <= 9999;
}

function lastMicrosecondBefore(instant: Date): string | undefined {
  const millisecondBefore = new Date(instant.getTime() - 1);
  return hasFourDigitUtcYear(millisecondBefore)
    ? millisecondBefore.toISOString().replace(/Z$/, "999Z")
    : undefined;
}

function instantOf(instant: Date): string | undefined {
  return hasFourDigitUtcYear(instant) ? instant.toISOString() : undefined;
}

export function auditEntriesQueryOf(search: AuditLogSearch): AuditEntriesQuery {
  const from = calendarDayOf(search.from);
  const to = calendarDayOf(search.to);
  const createdAfter =
    from === null ? undefined : lastMicrosecondBefore(localMidnight(from));
  const createdBefore =
    to === null
      ? undefined
      : instantOf(localMidnight({ ...to, date: to.date + 1 }));
  return {
    ...(search.type !== undefined && { type: search.type }),
    ...(search.actor !== undefined && { actorId: search.actor }),
    ...(createdAfter !== undefined && { createdAfter }),
    ...(createdBefore !== undefined && { createdBefore }),
    ...(search.hideSignIns === true && { hideSignIns: "true" as const }),
  };
}

export function dayCount(days: number): string {
  return days === 1 ? "1 day" : `${days} days`;
}

const auditOutcomes = ["success", "failure", "denied"] as const;

export type AuditOutcome = (typeof auditOutcomes)[number];

export const outcomeLabels: Record<AuditOutcome, string> = {
  success: "Success",
  failure: "Failure",
  denied: "Denied",
};

export function outcomeOf(
  metadata: AuditEntry["metadata"],
): AuditOutcome | null {
  return auditOutcomes.find((outcome) => outcome === metadata.outcome) ?? null;
}

const keysHoldingNamedIds = new Set([
  "userId",
  "providerId",
  "agentId",
  "approvedBy",
  "teamId",
]);

function shownValueOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(shownValueOf).join(", ");
  return JSON.stringify(value);
}

export function metadataFieldsOf(
  metadata: AuditEntry["metadata"],
  names: ReadonlyMap<string, string>,
): { key: string; value: string }[] {
  return Object.entries(metadata)
    .filter(([key]) => key !== "outcome")
    .map(([key, value]) => ({
      key,
      value:
        keysHoldingNamedIds.has(key) && typeof value === "string"
          ? (names.get(value) ?? value)
          : shownValueOf(value),
    }));
}
