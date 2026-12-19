import { ActorId, type AuditEntry, AuditEntryType } from "@resolay/schema";

export type AuditLogSearch = {
  type?: string;
  actor?: ActorId;
  from?: string;
  to?: string;
  hideSignIns?: true;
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

const calendarDay = /^(\d{4})-(\d{2})-(\d{2})$/;

function localMidnight(year: number, monthIndex: number, date: number): Date {
  const midnight = new Date(2000, 0, 1);
  midnight.setFullYear(year, monthIndex, date);
  return midnight;
}

function localMidnightOf(day: unknown, daysLater: number): Date | null {
  if (typeof day !== "string") return null;
  const match = calendarDay.exec(day);
  if (match === null) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const date = Number(match[3]);
  const midnight = localMidnight(year, monthIndex, date);
  if (
    midnight.getFullYear() !== year ||
    midnight.getMonth() !== monthIndex ||
    midnight.getDate() !== date
  ) {
    return null;
  }
  return localMidnight(year, monthIndex, date + daysLater);
}

function isCalendarDay(value: unknown): value is string {
  return localMidnightOf(value, 0) !== null;
}

export function auditLogSearchOf(
  search: Record<string, unknown>,
): AuditLogSearch {
  const types = auditTypesOf(search.type);
  const actor = ActorId.safeParse(search.actor);
  return {
    ...(types.length > 0 && { type: types.join(",") }),
    ...(actor.success && { actor: actor.data }),
    ...(isCalendarDay(search.from) && { from: search.from }),
    ...(isCalendarDay(search.to) && { to: search.to }),
    ...((search.hideSignIns === true || search.hideSignIns === "true") && {
      hideSignIns: true as const,
    }),
  };
}

export function auditEntriesQueryOf(search: AuditLogSearch): AuditEntriesQuery {
  const after = localMidnightOf(search.from, 0);
  const before = localMidnightOf(search.to, 1);
  return {
    ...(search.type !== undefined && { type: search.type }),
    ...(search.actor !== undefined && { actorId: search.actor }),
    ...(after !== null && { createdAfter: after.toISOString() }),
    ...(before !== null && { createdBefore: before.toISOString() }),
    ...(search.hideSignIns && { hideSignIns: "true" as const }),
  };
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

export type MetadataField = { key: string; value: string };

const keysNamingSomeone = new Set(["userId", "providerId"]);

function shownValueOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(shownValueOf).join(", ");
  return JSON.stringify(value);
}

export function metadataFieldsOf(
  metadata: AuditEntry["metadata"],
  names: ReadonlyMap<string, string>,
): MetadataField[] {
  return Object.entries(metadata)
    .filter(([key]) => key !== "outcome")
    .map(([key, value]) => ({
      key,
      value:
        keysNamingSomeone.has(key) && typeof value === "string"
          ? (names.get(value) ?? value)
          : shownValueOf(value),
    }));
}
