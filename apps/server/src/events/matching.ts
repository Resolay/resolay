import {
  type ContextBundle,
  defaultChatEventTypes,
  type Event,
  type HiddenTask,
  type OutcomeId,
  type Task,
  type TaskChange,
  type TaskId,
} from "@resolay/schema";
import { and, eq, inArray, isNull, like, or, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import {
  type OutcomeVisibility,
  showChangeOutcome,
  showTaskOutcome,
} from "../db/outcome-visibility.ts";
import { event } from "../db/schema.ts";

export type Viewer = {
  id: string;
  active: boolean;
  isAdmin: boolean;
  isOwner: boolean;
  isAgent: boolean;
  projectIds: ReadonlySet<string>;
  publicProjectIds: ReadonlySet<string>;
};

export type VisibleEvent = {
  type: string;
  subject: { type: string; id: string };
  projectId: string | null;
  removedActorId: string | null;
  teamPublic: boolean;
};

export type MatchableEvent = VisibleEvent & {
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

export function shownTo(
  viewer: Pick<Viewer, "isOwner" | "projectIds">,
  event: Event,
  visibleOutcome: OutcomeVisibility,
  readsNeighbour: (id: TaskId, teamId: string) => boolean = () => false,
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
  ): Listed | HiddenTask =>
    "hidden" in task
      ? task
      : viewer.isOwner ||
          viewer.projectIds.has(task.projectId) ||
          (task.projectId === event.projectId &&
            readsNeighbour(task.id, task.projectId))
        ? showTaskOutcome(task, visibleOutcome)
        : { id: task.id, hidden: true };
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
): Event {
  const teamId = event.projectId;
  const shown = shownTo(
    { isOwner: false, projectIds: new Set(teamId ? [teamId] : []) },
    event,
    visibleOutcome,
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
    (viewer.isOwner ||
      (viewer.isAdmin && event.projectId === null) ||
      (event.subject.type === "actor" && event.subject.id === viewer.id) ||
      removesViewer(viewer, event) ||
      (event.projectId !== null &&
        (viewer.projectIds.has(event.projectId) ||
          (event.teamPublic && viewer.publicProjectIds.has(event.projectId)))))
  );
}

export function visibleCondition(viewer: Viewer): SQL | undefined {
  if (!viewer.active) return sql`false`;
  if (viewer.isOwner) return undefined;
  const ownSubject = and(
    eq(event.subjectType, "actor"),
    eq(event.subjectId, viewer.id),
  );
  return or(
    viewer.isAdmin ? isNull(event.projectId) : ownSubject,
    eq(removedActorId, viewer.id),
    viewer.projectIds.size === 0
      ? undefined
      : inArray(event.projectId, [...viewer.projectIds]),
    viewer.publicProjectIds.size === 0
      ? undefined
      : and(
          eq(event.teamPublic, true),
          inArray(event.projectId, [...viewer.publicProjectIds]),
        ),
  );
}

export function concernsCondition(
  viewer: Viewer,
  visits: boolean,
): SQL | undefined {
  const visible = visibleCondition(viewer);
  const teams = [...viewer.projectIds, ...viewer.publicProjectIds];
  const tookATaskAway = and(
    eq(event.type, "task.updated"),
    inArray(sql`${event.data}->'previous'->>'projectId'`, teams),
  );
  const changedAPublicTeam = visits
    ? and(eq(event.type, "project.updated"), eq(event.teamPublic, true))
    : undefined;
  return visible && or(visible, tookATaskAway, changedAPublicTeam);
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
