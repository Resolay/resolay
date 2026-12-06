import type { Event, ResolvedOrHiddenTask } from "@resolay/schema";
import { and, eq, inArray, like, or, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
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
  data: unknown;
};

const RemovedMember = z.object({
  object: z.object({ actor: z.object({ id: z.string() }) }),
});

function removesViewer(viewer: Viewer, event: MatchableEvent): boolean {
  return (
    event.type === "project.member_removed" &&
    RemovedMember.safeParse(event.data).data?.object.actor.id === viewer.id
  );
}

export function shownTo(viewer: Viewer, event: Event): Event {
  if (viewer.isAdmin) return event;
  const hide = (tasks: readonly ResolvedOrHiddenTask[]) =>
    tasks.map(
      (task): ResolvedOrHiddenTask =>
        "hidden" in task || viewer.projectIds.has(task.projectId)
          ? task
          : { id: task.id, hidden: true },
    );
  switch (event.type) {
    case "task.unblocked":
      return {
        ...event,
        data: { ...event.data, blockers: hide(event.data.blockers) },
      };
    case "task.children_resolved":
      return {
        ...event,
        data: { ...event.data, children: hide(event.data.children) },
      };
    default:
      return event;
  }
}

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
      removesViewer(viewer, event) ||
      (event.projectId !== null && viewer.projectIds.has(event.projectId)))
  );
}

export function visibleCondition(viewer: Viewer): SQL | undefined {
  if (viewer.isAdmin) return undefined;
  const ownSubject = and(
    eq(event.subjectType, "actor"),
    eq(event.subjectId, viewer.id),
  );
  const ownRemoval = and(
    eq(event.type, "project.member_removed"),
    sql`${event.data}->'object'->'actor'->>'id' = ${viewer.id}`,
  );
  return viewer.projectIds.size === 0
    ? or(ownSubject, ownRemoval)
    : or(
        ownSubject,
        ownRemoval,
        inArray(event.projectId, [...viewer.projectIds]),
      );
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
