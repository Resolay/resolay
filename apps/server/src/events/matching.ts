import {
  type ContextBundle,
  defaultChatEventTypes,
  type Event,
  type EventType,
  type HiddenTask,
  type OutcomeId,
  type Task,
  type TaskChange,
  type TaskId,
} from "@resolay/schema";
import {
  and,
  eq,
  inArray,
  isNull,
  like,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Queryable } from "../db/client.ts";
import {
  type OutcomeVisibility,
  showChangeOutcome,
  showTaskOutcome,
} from "../db/outcome-visibility.ts";
import { event, project, task, webhookSubscription } from "../db/schema.ts";

export type Viewer = {
  id: string;
  active: boolean;
  isAdmin: boolean;
  isAgent: boolean;
  projectIds: ReadonlySet<string>;
  publicProjectIds: ReadonlySet<string>;
};

export type EventReader = Viewer & {
  projectIds: Set<string>;
  publicProjectIds: Set<string>;
  hiddenProjectIds: string[];
  deletedMemberships: string[];
  deletedPublicProjectIds: string[];
};

const recoverableProjectEvents = [
  "project.deleted",
  "project.restored",
] satisfies EventType[];
const projectLifecycleEvents: string[] = [
  ...recoverableProjectEvents,
  "project.purged" satisfies EventType,
];

export type VisibleEvent = {
  type: string;
  subject: { type: string; id: string };
  projectId: string | null;
  removedActorId: string | null;
  teamPublic: boolean;
};

export type MatchableEvent = VisibleEvent & {
  seq: number;
  involvedActorIds: readonly string[];
};

export type ChatMatchableEvent = VisibleEvent & {
  notifiesChannel: boolean;
  notifiedActorIds: readonly string[];
};

const removedActorId = sql<
  string | null
>`CASE WHEN ${event.type} = ${"project.member_removed"} THEN ${event.data}->'object'->'actor'->>'id' END`;

export const visibleColumns = {
  seq: event.seq,
  type: event.type,
  subject: { type: event.subjectType, id: event.subjectId },
  projectId: event.projectId,
  removedActorId,
  teamPublic: event.teamPublic,
};

export const matchableColumns = {
  ...visibleColumns,
  involvedActorIds: event.involvedActorIds,
};

export const chatMatchableColumns = {
  ...visibleColumns,
  notifiesChannel: event.notifiesChannel,
  notifiedActorIds: event.notifiedActorIds,
};

function removesViewer(viewer: Viewer, event: VisibleEvent): boolean {
  return event.removedActorId === viewer.id;
}

type LocateNeighbour = (
  id: TaskId,
  teamId: string,
) => "hidden" | "sameTeam" | undefined;

export async function shownWithNeighbours<Result>(
  db: Queryable,
  show: (locate: LocateNeighbour) => Result,
): Promise<Result> {
  const ids = new Set<TaskId>();
  const first = show((id) => {
    ids.add(id);
    return undefined;
  });
  if (ids.size === 0) return first;
  const rows = await db
    .select({
      id: task.id,
      teamId: task.projectId,
      deletedAt: project.deletedAt,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(inArray(task.id, [...ids]));
  const locations = new Map(rows.map((row) => [row.id, row]));
  return show((id, teamId) => {
    const now = locations.get(id);
    if (!now || now.deletedAt) return "hidden";
    return now.teamId === teamId ? "sameTeam" : undefined;
  });
}

export function shownTo(
  viewer: Pick<Viewer, "projectIds">,
  event: Event,
  visibleOutcome: OutcomeVisibility,
  locate: LocateNeighbour = () => undefined,
): Event {
  const showObject = <Carrier extends { data: { object: Task } }>(
    carrier: Carrier,
  ): Carrier => ({
    ...carrier,
    data: {
      ...carrier.data,
      object: showTaskOutcome(carrier.data.object, visibleOutcome),
    },
  });
  const hideHandOff = <
    Carrier extends {
      data: {
        object: Task;
        change: TaskChange;
        context?: ContextBundle | undefined;
      };
    },
  >(
    carrier: Carrier,
  ): Carrier =>
    hideGraph<Carrier>(
      showObject<Carrier>({
        ...carrier,
        data: {
          ...carrier.data,
          change: showChangeOutcome(carrier.data.change, visibleOutcome),
        },
      }),
    );
  const hide = <
    Listed extends {
      id: TaskId;
      projectId: string;
      outcomeId: OutcomeId | null;
    },
  >(
    task: Listed | HiddenTask,
  ): Listed | HiddenTask => {
    if ("hidden" in task) return task;
    const location = locate(task.id, task.projectId);
    return location !== "hidden" &&
      (viewer.projectIds.has(task.projectId) ||
        (task.projectId === event.projectId && location === "sameTeam"))
      ? showTaskOutcome(task, visibleOutcome)
      : { id: task.id, hidden: true };
  };
  const hideGraph = <
    Carrier extends { data: { context?: ContextBundle | undefined } },
  >(
    carrier: Carrier,
  ): Carrier => {
    const { context } = carrier.data;
    if (!context) return carrier;
    const { parent, children, blockers, blocking } = context.graph;
    const graph = {
      parent: parent && hide(parent),
      children: children.map(hide),
      blockers: blockers.map(hide),
      blocking: blocking.map(hide),
    };
    return {
      ...carrier,
      data: {
        ...carrier.data,
        context: {
          ...context,
          task: showTaskOutcome(context.task, visibleOutcome),
          relayTrail: context.relayTrail.map((item) => ({
            ...item,
            change: showChangeOutcome(item.change, visibleOutcome),
          })),
          graph,
        },
      },
    };
  };
  switch (event.type) {
    case "task.created":
    case "task.archived":
    case "task.restored":
      return showObject(event);
    case "task.updated":
      return showObject({
        ...event,
        data: {
          ...event.data,
          previous: showTaskOutcome(event.data.previous, visibleOutcome),
        },
      });
    case "task.unblocked":
      return showObject({
        ...event,
        data: { ...event.data, blockers: event.data.blockers.map(hide) },
      });
    case "task.children_resolved":
      return showObject({
        ...event,
        data: { ...event.data, children: event.data.children.map(hide) },
      });
    case "task.assigned":
    case "task.delegated":
      return hideHandOff(event);
    case "comment.created":
      return hideGraph(event);
    default:
      return event;
  }
}

const placeFields = new Set(["projectId", "teamId", "identifier", "number"]);

export function shownToOwnTeam(
  event: Event,
  visibleOutcome: OutcomeVisibility,
  locate: LocateNeighbour = () => undefined,
): Event {
  const teamId = event.projectId;
  const shown = shownTo(
    { projectIds: new Set(teamId ? [teamId] : []) },
    event,
    visibleOutcome,
    locate,
  );
  const withoutMove = <Change extends Pick<TaskChange, "changes">>(
    change: Change,
  ): Change => {
    const { projectId, identifier: _, ...changes } = change.changes;
    return projectId ? { ...change, changes } : change;
  };
  const withoutMoves = <
    Carrier extends {
      data: { change?: TaskChange; context?: ContextBundle | undefined };
    },
  >(
    carrier: Carrier,
  ): Carrier => {
    const { change, context } = carrier.data;
    return {
      ...carrier,
      data: {
        ...carrier.data,
        ...(change && { change: withoutMove(change) }),
        ...(context && {
          context: {
            ...context,
            relayTrail: context.relayTrail.map((item) => ({
              ...item,
              change: withoutMove(item.change),
            })),
          },
        }),
      },
    };
  };
  switch (shown.type) {
    case "task.updated": {
      if (shown.data.previous.projectId === undefined) return shown;
      const previous = Object.fromEntries(
        Object.entries(shown.data.previous).filter(
          ([field]) => !placeFields.has(field),
        ),
      );
      return { ...shown, data: { ...shown.data, previous } };
    }
    case "task.assigned":
    case "task.delegated":
    case "comment.created":
      return withoutMoves(shown);
    default:
      return shown;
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

export function visibleTo(viewer: Viewer, event: VisibleEvent): boolean {
  return (
    viewer.active &&
    ((viewer.isAdmin && event.projectId === null) ||
      (event.subject.type === "actor" && event.subject.id === viewer.id) ||
      removesViewer(viewer, event) ||
      (event.projectId !== null &&
        (viewer.projectIds.has(event.projectId) ||
          (event.teamPublic && viewer.publicProjectIds.has(event.projectId)))))
  );
}

function projectAccess(
  joined: Iterable<string>,
  publicTeams: Iterable<string>,
): SQL | undefined {
  const members = [...joined];
  const visits = [...publicTeams];
  return or(
    members.length ? inArray(event.projectId, members) : undefined,
    visits.length
      ? and(eq(event.teamPublic, true), inArray(event.projectId, visits))
      : undefined,
  );
}

export const deliverable = sql<boolean>`CASE
WHEN ${event.taskId} IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM ${task} WHERE ${task.id} = ${event.taskId}
) THEN false
WHEN EXISTS (
  SELECT 1 FROM ${project} WHERE deleted_at IS NOT NULL OR skip_delivery_through_seq > 0
) THEN NOT EXISTS (
  SELECT 1 FROM ${project} p
  WHERE (p.deleted_at IS NOT NULL OR p.skip_delivery_through_seq >= ${event.seq})
    AND p.id IN (
      ${event.projectId},
      CASE WHEN ${event.type} = 'webhook.ping' THEN
        (SELECT s.team_id FROM ${webhookSubscription} s WHERE s.id = ${event.subjectId})
      END)
    OR p.deleted_at IS NOT NULL AND p.id = (
      SELECT t.project_id FROM ${task} t WHERE t.id = ${event.taskId}
    )
) ELSE true END`;

export function deliverableAt(seq: PgColumn | number) {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${event} WHERE ${event.seq} = ${seq} AND ${deliverable})`;
}

export async function deliverableSeqs(db: Queryable, seqs: number[]) {
  if (!seqs.length) return new Set<number>();
  const allowed = await db
    .select({ seq: event.seq })
    .from(event)
    .where(and(inArray(event.seq, seqs), deliverable));
  return new Set(allowed.map((row) => row.seq));
}

export function outsideDeletedTeams(
  hidden: SQL = sql`array(select ${project.id} from ${project} where ${project.deletedAt} is not null)`,
): SQL {
  return sql`case when cardinality(${hidden}) = 0 then true else
    coalesce(${event.projectId} <> all(${hidden}), true)
    and (${event.taskId} is null or exists (
      select 1 from ${task} where ${task.id} = ${event.taskId}
        and ${task.projectId} <> all(${hidden})))
    end`;
}

export function visibleCondition(
  viewer: EventReader,
  refresh: SQL | undefined,
): SQL | undefined {
  if (!viewer.active) return sql`false`;
  const outside = viewer.hiddenProjectIds.length
    ? outsideDeletedTeams(sql`${sql.param(viewer.hiddenProjectIds)}::uuid[]`)
    : undefined;
  const ownSubject = and(
    eq(event.subjectType, "actor"),
    eq(event.subjectId, viewer.id),
  );
  const ordinary = or(
    viewer.isAdmin ? isNull(event.projectId) : ownSubject,
    eq(removedActorId, viewer.id),
    projectAccess(viewer.projectIds, viewer.publicProjectIds),
    refresh,
  );
  if (!outside) return ordinary;
  const lifecycle = projectAccess(
    viewer.deletedMemberships,
    viewer.deletedPublicProjectIds,
  );
  return or(
    and(outside, ordinary, ne(event.type, "project.purged")),
    lifecycle && and(inArray(event.type, recoverableProjectEvents), lifecycle),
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
  roles?: { seq: number; previous: string }[];
  filter: { types: readonly string[]; projectIds: readonly string[] };
} & (
  | { resource: "legacy"; owner: Viewer }
  | { resource: "team"; teamId: string }
  | { resource: "workspace" }
);

function covers(
  subscription: MatchableSubscription,
  event: MatchableEvent,
): boolean {
  switch (subscription.resource) {
    case "legacy": {
      const { owner } = subscription;
      return (
        (!owner.isAgent || event.involvedActorIds.includes(owner.id)) &&
        visibleTo(owner, event)
      );
    }
    case "team":
      return event.projectId === subscription.teamId;
    case "workspace":
      return event.projectId === null
        ? event.type !== "agent.project_access_changed"
        : event.teamPublic;
  }
}

export function subscriptionMatches(
  subscription: MatchableSubscription,
  event: MatchableEvent,
): boolean {
  if (projectLifecycleEvents.includes(event.type)) return false;
  if (subscription.resource === "legacy" && !subscription.owner.isAgent) {
    if (!subscription.owner.isAdmin) return false;
    const next = subscription.roles?.find((change) => change.seq > event.seq);
    if (next?.previous === "member") return false;
  }
  if (event.type === "webhook.ping") {
    return (
      event.subject.id === subscription.id &&
      (subscription.resource !== "legacy" || subscription.owner.active)
    );
  }
  const { filter } = subscription;
  return (
    typeMatches(filter.types, event.type) &&
    projectMatches(filter.projectIds, event) &&
    covers(subscription, event)
  );
}

export type MatchableChatScope = {
  projectId: string | null;
  types: readonly string[];
  userId: string | null;
  mentions: boolean | null;
};

const defaultSet: ReadonlySet<string> = new Set(defaultChatEventTypes);

function chatTypeMatches(
  types: readonly string[],
  event: ChatMatchableEvent,
): boolean {
  return (
    event.notifiesChannel &&
    (types.length === 0
      ? defaultSet.has(event.type)
      : types.includes(event.type))
  );
}

export function chatScopeMatches(
  scope: MatchableChatScope,
  user: Viewer | null,
  event: ChatMatchableEvent,
): boolean {
  if (projectLifecycleEvents.includes(event.type)) return false;
  if (scope.projectId !== null) {
    return (
      event.projectId === scope.projectId && chatTypeMatches(scope.types, event)
    );
  }
  return (
    user !== null &&
    event.notifiedActorIds.includes(user.id) &&
    (scope.mentions === true || event.type !== "comment.created") &&
    visibleTo(user, event)
  );
}
