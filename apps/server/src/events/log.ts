import { AsyncLocalStorage } from "node:async_hooks";
import {
  ActorId,
  type ActorKind,
  type ContextBundle,
  contextCapBytes,
  Event,
  type EventType,
  type OutcomeId,
  type ProjectId,
  type SubjectType,
  type TaskId,
  withTeamId,
  withVisibleTeamId,
} from "@resolay/schema";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  type Database,
  one,
  type Queryable,
  type Transaction,
} from "../db/client.ts";
import { withContexts } from "../db/context.ts";
import { saveRequiredTaskPlaces } from "../db/required-tasks.ts";
import {
  actor,
  connectionEvent,
  type EventConnection,
  event,
  eventLogHead,
  type NotificationRecipient,
  project,
  task,
} from "../db/schema.ts";
import {
  peopleAmong,
  subscribeReaders,
  subscribersOf,
} from "../db/subscriptions.ts";
import {
  involvedActorIds,
  notificationsPerEvent,
  notifiedActorIdsPerEvent,
  notifiesChannel,
  subscriptionsOf,
} from "./involvement.ts";

export const eventsChannel = "resolay_events";

export const requestConnection =
  new AsyncLocalStorage<EventConnection | null>();

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export type NewEvent = DistributiveOmit<
  Event,
  "id" | "seq" | "occurredAt" | "schemaVersion"
>;

export type EventRow = typeof event.$inferSelect;

function addTeamId(value: { projectId: ProjectId | null }): void {
  Object.assign(value, { teamId: value.projectId });
}

type StoredContext = z.input<typeof ContextBundle>;

function preserveStoredOutcomeId(
  snapshot: { id: TaskId; outcomeId?: OutcomeId | null },
  stored: object | null | undefined,
): void {
  if (stored && !Object.hasOwn(stored, "outcomeId")) delete snapshot.outcomeId;
}

function preserveStoredResolution(
  snapshot: { resolvedById?: unknown; resolvedAt?: unknown } | null,
  stored: object | null | undefined,
): void {
  if (snapshot && stored && !Object.hasOwn(stored, "resolvedById")) {
    delete snapshot.resolvedById;
    delete snapshot.resolvedAt;
  }
}

function contextWithTeamIds(
  context: ContextBundle,
  stored: StoredContext,
): ContextBundle {
  const { task, graph } = context;
  preserveStoredOutcomeId(task, stored.task);
  const counted: { pullRequestCount?: number } = task;
  if (!Object.hasOwn(stored.task, "pullRequestCount")) {
    delete counted.pullRequestCount;
  }
  for (const [i, item] of context.comments.entries())
    preserveStoredResolution(item, stored.comments[i]);
  for (const [i, item] of context.relayTrail.entries())
    preserveStoredResolution(item.handoff, stored.relayTrail[i]?.handoff);
  if (graph.parent) preserveStoredOutcomeId(graph.parent, stored.graph.parent);
  for (const direction of ["children", "blockers", "blocking"] as const) {
    for (const [index, node] of graph[direction].entries()) {
      preserveStoredOutcomeId(node, stored.graph[direction][index]);
    }
  }
  const enriched = {
    ...context,
    task: withTeamId(task),
    graph: {
      ...graph,
      parent: graph.parent && withVisibleTeamId(graph.parent),
      children: graph.children.map(withVisibleTeamId),
      blockers: graph.blockers.map(withVisibleTeamId),
      blocking: graph.blocking.map(withVisibleTeamId),
    },
  };
  return Buffer.byteLength(JSON.stringify(enriched)) <= contextCapBytes
    ? enriched
    : context;
}

export function toEvent(row: EventRow) {
  const answer = Event.parse({
    id: row.id,
    seq: row.seq,
    type: row.type,
    occurredAt: row.occurredAt.toISOString(),
    actor: { id: row.actorId, kind: row.actorKind },
    subject: { type: row.subjectType, id: row.subjectId },
    taskId: row.taskId,
    projectId: row.projectId,
    schemaVersion: row.schemaVersion,
    data: row.data,
  });
  const { data } = answer;
  if ("object" in data && "projectId" in data.object) {
    addTeamId(data.object);
  }
  if (
    "previous" in data &&
    "projectId" in data.previous &&
    data.previous.projectId !== undefined
  ) {
    Object.assign(data.previous, { teamId: data.previous.projectId });
  }
  if ("blockers" in data)
    data.blockers = data.blockers.map((node) =>
      "projectId" in node ? withTeamId(node) : node,
    );
  if ("children" in data)
    data.children = data.children.map((node) =>
      "projectId" in node ? withTeamId(node) : node,
    );
  if ("context" in data && data.context) {
    const { context: stored } = row.data as { context: StoredContext };
    data.context = contextWithTeamIds(data.context, stored);
  }
  return withTeamId(answer);
}

async function taskHolders(
  tx: Transaction,
  events: readonly NewEvent[],
): Promise<ReadonlyMap<TaskId | null, ActorId | null>> {
  const taskIds = [
    ...new Set(
      events.flatMap((each) =>
        (each.type === "comment.created" ||
          each.type === "pull_request.updated") &&
        each.taskId
          ? [each.taskId]
          : [],
      ),
    ),
  ];
  if (taskIds.length === 0) return new Map();
  const rows = await tx
    .select({ id: task.id, holderId: task.holderId })
    .from(task)
    .where(inArray(task.id, taskIds));
  return new Map<TaskId | null, ActorId | null>(
    rows.map((row) => [row.id, row.holderId]),
  );
}

async function inboxRecipientsPerEvent(
  tx: Transaction,
  events: readonly NewEvent[],
  holders: ReadonlyMap<TaskId | null, ActorId | null>,
): Promise<NotificationRecipient[][]> {
  await subscribeReaders(tx, subscriptionsOf(events));
  const taskIds = events.flatMap((each) => (each.taskId ? [each.taskId] : []));
  const drafted = notificationsPerEvent(
    events,
    await subscribersOf(tx, taskIds),
    holders,
  );
  const people = await peopleAmong(
    tx,
    drafted.flat().map((recipient) => recipient.userId),
  );
  const prIds = events.flatMap((each) =>
    each.type === "pull_request.updated" && each.taskId ? [each.taskId] : [],
  );
  const archived = new Set(
    prIds.length === 0
      ? []
      : (
          await tx
            .select({ id: task.id })
            .from(task)
            .where(and(inArray(task.id, prIds), isNotNull(task.archivedAt)))
        ).map((row) => row.id),
  );
  return drafted.map((recipients, index) => {
    const each = events[index];
    return each?.type === "pull_request.updated" &&
      each.taskId &&
      archived.has(each.taskId)
      ? []
      : recipients.filter((recipient) => people.has(recipient.userId));
  });
}

function changesVisibility({ type, data }: NewEvent): boolean {
  return (
    type === "project.updated" &&
    "previous" in data &&
    "visibility" in data.previous
  );
}

const insertBatch = 1000;

async function appendEvents(
  tx: Transaction,
  written: readonly NewEvent[],
): Promise<number[]> {
  if (written.length === 0) return [];
  const events = await withContexts(tx, written);
  const holders = await taskHolders(tx, events);
  const head = one(
    await tx
      .insert(eventLogHead)
      .values({ lastSeq: events.length })
      .onConflictDoUpdate({
        target: eventLogHead.id,
        set: { lastSeq: sql`${eventLogHead.lastSeq} + ${events.length}` },
      })
      .returning({ lastSeq: eventLogHead.lastSeq }),
  );
  const firstSeq = head.lastSeq - events.length + 1;
  const seqs = events.map((_, index) => firstSeq + index);
  const notified = notifiedActorIdsPerEvent(events);
  const notifications = await inboxRecipientsPerEvent(tx, events, holders);
  const rows = events.map((newEvent, index) => ({
    seq: firstSeq + index,
    type: newEvent.type,
    actorId: newEvent.actor.id,
    actorKind: newEvent.actor.kind,
    subjectType: newEvent.subject.type,
    subjectId: newEvent.subject.id,
    taskId: newEvent.taskId,
    projectId: newEvent.projectId,
    data: newEvent.data,
    involvedActorIds: involvedActorIds(
      newEvent,
      holders.get(newEvent.taskId) ?? null,
    ),
    notifiesChannel: notifiesChannel(newEvent),
    notifiedActorIds: notified[index],
    notifications: notifications[index],
    teamPublic:
      changesVisibility(newEvent) ||
      sql<boolean>`coalesce((select ${project.visibility} = 'public' from ${project} where ${project.id} = ${newEvent.projectId}), false)`.inlineParams(),
  }));
  const connection = requestConnection.getStore();
  for (let start = 0; start < rows.length; start += insertBatch) {
    const inserted = await tx
      .insert(event)
      .values(rows.slice(start, start + insertBatch))
      .returning({
        seq: event.seq,
        eventId: event.id,
        type: event.type,
        actorId: event.actorId,
        actorKind: event.actorKind,
        subjectType: event.subjectType,
        subjectId: event.subjectId,
        taskId: event.taskId,
      });
    if (connection) {
      await tx
        .insert(connectionEvent)
        .values(inserted.map((row) => ({ ...row, connection })));
    }
  }
  await notifyEvents(tx);
  return seqs;
}

export async function headSeq(db: Queryable): Promise<number> {
  const [head] = await db
    .select({ lastSeq: eventLogHead.lastSeq })
    .from(eventLogHead);
  return head?.lastSeq ?? 0;
}

export async function notifyEvents(db: Queryable): Promise<void> {
  await db.execute(sql`SELECT pg_notify(${eventsChannel}, '')`);
}

export type WriteWithEvents<Result> = { result: Result; events: NewEvent[] };

export type Refusable<Result, Refusal> =
  | WriteWithEvents<Result>
  | { refusal: Refusal };

export async function transactWithEvents<Result>(
  db: Database | Transaction,
  work: (tx: Transaction) => Promise<WriteWithEvents<Result>>,
): Promise<{ result: Result; seqs: number[] }> {
  return db.transaction(async (tx) => {
    const { result, events } = await work(tx);
    await saveRequiredTaskPlaces(tx, events);
    const seqs = await appendEvents(tx, events);
    return { result, seqs };
  });
}

export type EventActor = { id: string; kind: ActorKind };

export async function systemActor(db: Queryable): Promise<EventActor> {
  const [row] = await db
    .select({ id: actor.id })
    .from(actor)
    .where(eq(actor.kind, "system"));
  if (!row) throw new Error("The system actor is missing; run setup first.");
  return { id: row.id, kind: "system" };
}

type DataInput<Type extends EventType> = z.input<
  Extract<
    (typeof Event.options)[number],
    { shape: { type: z.ZodLiteral<Type> } }
  >
>["data"];

export function newEvent<Type extends EventType>(
  type: Type,
  by: EventActor,
  subject: { type: SubjectType; id: string },
  data: DataInput<Type>,
  projectId: ProjectId | null = null,
  taskId: TaskId | null = null,
): NewEvent {
  const schema = Event.options.find(
    (option) => option.shape.type.value === type,
  );
  if (!schema) throw new Error(`Unknown event type ${type}`);
  return {
    type,
    actor: { id: ActorId.parse(by.id), kind: by.kind },
    subject,
    taskId,
    projectId,
    data: schema.shape.data.parse(data),
  } as NewEvent;
}

export function previousValues<Shape extends object>(
  before: Shape,
  after: Shape,
): Partial<Shape> {
  return Object.fromEntries(
    Object.entries(before).filter(
      ([key, value]) => after[key as keyof Shape] !== value,
    ),
  ) as Partial<Shape>;
}
