import { and, eq, inArray, like, or, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { event } from "../db/schema.ts";

export type Viewer = {
  id: string;
  active: boolean;
  isAdmin: boolean;
  projectIds: ReadonlySet<string>;
};

export type MatchableEvent = {
  type: string;
  subject: { type: string; id: string };
  projectId: string | null;
};

export function typeMatches(
  patterns: readonly string[],
  type: string,
): boolean {
  return (
    patterns.length === 0 ||
    patterns.some(
      (pattern) =>
        pattern === "*" ||
        pattern === type ||
        (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1))),
    )
  );
}

export function typePatternCondition(
  column: PgColumn,
  patterns: readonly string[],
): SQL | undefined {
  if (patterns.length === 0 || patterns.includes("*")) return undefined;
  const exact = patterns.filter((pattern) => !pattern.endsWith(".*"));
  const prefixes = patterns
    .filter((pattern) => pattern.endsWith(".*"))
    .map((pattern) =>
      like(column, `${pattern.slice(0, -1).replaceAll("_", "\\_")}%`),
    );
  return or(...(exact.length > 0 ? [inArray(column, exact)] : []), ...prefixes);
}

export function visibleTo(viewer: Viewer, event: MatchableEvent): boolean {
  return (
    viewer.active &&
    (viewer.isAdmin ||
      (event.subject.type === "actor" && event.subject.id === viewer.id) ||
      (event.projectId !== null && viewer.projectIds.has(event.projectId)))
  );
}

export function visibleCondition(viewer: Viewer): SQL | undefined {
  if (viewer.isAdmin) return undefined;
  const ownSubject = and(
    eq(event.subjectType, "actor"),
    eq(event.subjectId, viewer.id),
  );
  return viewer.projectIds.size === 0
    ? ownSubject
    : or(ownSubject, inArray(event.projectId, [...viewer.projectIds]));
}

export function projectMatches(
  projectIds: readonly string[],
  event: MatchableEvent,
): boolean {
  return (
    projectIds.length === 0 ||
    (event.projectId !== null && projectIds.includes(event.projectId))
  );
}

export type MatchableSubscription = {
  id: string;
  filter: { types: readonly string[]; projectIds: readonly string[] };
  owner: Viewer;
};

export function subscriptionMatches(
  subscription: MatchableSubscription,
  event: MatchableEvent,
): boolean {
  if (event.type === "webhook.ping") {
    return subscription.owner.active && event.subject.id === subscription.id;
  }
  return (
    typeMatches(subscription.filter.types, event.type) &&
    projectMatches(subscription.filter.projectIds, event) &&
    visibleTo(subscription.owner, event)
  );
}
