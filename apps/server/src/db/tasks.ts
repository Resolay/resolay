import {
  ActorId,
  ActorRef,
  CommentId,
  type CreateTask,
  LabelGroupId,
  LabelId,
  type ProjectId,
  StatusId,
  type StatusType,
  Task,
  TaskChangeId,
  TaskId,
  TaskIdentifier,
  type TaskListQuery,
  type TaskRef,
  type TaskSort,
  taskIdentifierPattern,
  type User,
  type ValidationIssue,
} from "@resolay/schema";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  applyTaskPatch,
  archiveTask,
  type Departure,
  departurePatch,
  mentionedHandles,
  type TaskContext,
  type TaskPatch,
  type TaskRefusal,
  type TaskTarget,
  type TaskWrite,
  type Writer,
} from "../domain/tasks.ts";
import { type NewEvent, type Refusable, systemActor } from "../events/log.ts";
import { one, type Queryable, type Transaction } from "./client.ts";
import { lockTaskGraph } from "./locks.ts";
import { projectFor, statusesOf } from "./projects.ts";
import {
  actor,
  comment,
  label,
  project,
  projectMember,
  status,
  task,
  taskChange,
  taskLabel,
} from "./schema.ts";

export type TaskWriteRefusal = TaskRefusal | { problem: "not-found" };

const resolvedTypes: StatusType[] = ["completed", "canceled"];

const taskColumns = {
  id: task.id,
  projectId: task.projectId,
  key: project.key,
  number: task.number,
  title: task.title,
  description: task.description,
  statusId: task.statusId,
  priority: task.priority,
  assigneeId: task.assigneeId,
  delegateId: task.delegateId,
  holderId: task.holderId,
  creatorId: task.creatorId,
  labelIds: sql<
    string[]
  >`array(select ${taskLabel.labelId} from ${taskLabel} where ${taskLabel.taskId} = ${task.id} order by ${taskLabel.labelId})`,
  dueOn: task.dueOn,
  version: task.version,
  createdAt: task.createdAt,
  updatedAt: task.updatedAt,
  completedAt: task.completedAt,
  canceledAt: task.canceledAt,
  archivedAt: task.archivedAt,
};

function tasksQuery(db: Queryable) {
  return db
    .select(taskColumns)
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId));
}

type TaskRow = Awaited<ReturnType<typeof tasksQuery>>[number];

const isoOrNull = (date: Date | null) => date?.toISOString() ?? null;

export function toTask(row: TaskRow): Task {
  return Task.parse({
    ...row,
    identifier: `${row.key}-${row.number}`,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: isoOrNull(row.completedAt),
    canceledAt: isoOrNull(row.canceledAt),
    archivedAt: isoOrNull(row.archivedAt),
  });
}

function refCondition(ref: TaskRef): SQL {
  const identifier = taskIdentifierPattern.exec(ref);
  if (!identifier) return eq(task.id, TaskId.parse(ref));
  const [, key = "", number = ""] = identifier;
  return and(eq(project.key, key), eq(task.number, Number(number))) as SQL;
}

function visibleTo(user: User): SQL | undefined {
  if (user.role === "admin") return undefined;
  return inArray(
    task.projectId,
    sql`(select ${projectMember.projectId} from ${projectMember} where ${projectMember.actorId} = ${user.id})`,
  );
}

export async function findTask(
  db: Queryable,
  user: User,
  ref: TaskRef,
): Promise<Task | null> {
  const [row] = await tasksQuery(db).where(
    and(refCondition(ref), visibleTo(user)),
  );
  return row ? toTask(row) : null;
}

async function locateTask(
  tx: Transaction,
  user: User,
  ref: TaskRef,
): Promise<{ id: TaskId; projectId: ProjectId } | null> {
  const [row] = await tx
    .select({ id: task.id, projectId: task.projectId })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(and(refCondition(ref), visibleTo(user)));
  return row ?? null;
}

async function lockTask(tx: Transaction, id: TaskId): Promise<Task> {
  return toTask(
    one(
      await tasksQuery(tx).where(eq(task.id, id)).for("update", { of: task }),
    ),
  );
}

function handOffTargets(patch: TaskPatch): ActorId[] {
  return [patch.assigneeId, patch.delegateId].flatMap((id) =>
    id === undefined || id === null ? [] : [id],
  );
}

async function lockActiveMembers(
  tx: Transaction,
  projectId: ProjectId,
  actorIds: readonly ActorId[],
): Promise<Set<ActorId>> {
  const ids = [...new Set(actorIds)].sort();
  if (ids.length === 0) return new Set();
  const held = await tx
    .select({ actorId: projectMember.actorId })
    .from(projectMember)
    .where(
      and(
        eq(projectMember.projectId, projectId),
        inArray(projectMember.actorId, ids),
      ),
    )
    .orderBy(asc(projectMember.actorId))
    .for("share");
  if (held.length === 0) return new Set();
  const active = await tx
    .select({ id: actor.id })
    .from(actor)
    .where(
      and(
        inArray(
          actor.id,
          held.map((row) => row.actorId),
        ),
        isNull(actor.deactivatedAt),
      ),
    );
  return new Set(active.map((row) => ActorId.parse(row.id)));
}

async function allocateNumber(
  tx: Transaction,
  projectId: ProjectId,
): Promise<number> {
  const { number } = one(
    await tx
      .update(project)
      .set({ nextNumber: sql`${project.nextNumber} + 1` })
      .where(eq(project.id, projectId))
      .returning({ number: sql<number>`${project.nextNumber} - 1` }),
  );
  return number;
}

const NewRowIds = z.object({
  task: TaskId,
  change: TaskChangeId,
  comment: CommentId,
  at: z.coerce.number().transform((ms) => new Date(ms).toISOString()),
});
type NewRowIds = z.infer<typeof NewRowIds>;

async function newRowIds(tx: Transaction): Promise<NewRowIds> {
  const { rows } = await tx.execute(
    sql`SELECT uuidv7() AS task, uuidv7() AS change, uuidv7() AS comment, (extract(epoch from date_trunc('milliseconds', clock_timestamp())) * 1000)::bigint AS at`,
  );
  return NewRowIds.parse(rows[0]);
}

async function actorRefs(
  tx: Transaction,
  ids: readonly (ActorId | null | undefined)[],
): Promise<Map<ActorId, ActorRef>> {
  const wanted = [...new Set(ids)].flatMap((id) => (id ? [id] : []));
  if (wanted.length === 0) return new Map();
  const rows = await tx
    .select({
      id: actor.id,
      kind: actor.kind,
      handle: actor.handle,
      displayName: actor.displayName,
    })
    .from(actor)
    .where(and(inArray(actor.id, wanted), ne(actor.kind, "system")));
  return new Map(
    rows.map((row) => [ActorId.parse(row.id), ActorRef.parse(row)]),
  );
}

export async function resolveMentions(
  db: Queryable,
  body: string,
): Promise<ActorId[]> {
  const handles = mentionedHandles(body);
  if (handles.length === 0) return [];
  const rows = await db
    .select({ id: actor.id, handle: actor.handle })
    .from(actor)
    .where(and(inArray(actor.handle, handles), ne(actor.kind, "system")));
  const byHandle = new Map(rows.map((row) => [row.handle, row.id]));
  return handles.flatMap((handle) => {
    const id = byHandle.get(handle);
    return id ? [ActorId.parse(id)] : [];
  });
}

async function labelPlacements(
  tx: Transaction,
  ids: readonly LabelId[] | undefined,
): Promise<TaskContext["labels"]> {
  if (!ids || ids.length === 0) return new Map();
  const rows = await tx
    .select({
      id: label.id,
      projectId: label.projectId,
      groupId: label.groupId,
    })
    .from(label)
    .where(inArray(label.id, [...ids]));
  return new Map(
    rows.map((row) => [
      LabelId.parse(row.id),
      {
        projectId: row.projectId,
        groupId: row.groupId === null ? null : LabelGroupId.parse(row.groupId),
      },
    ]),
  );
}

async function loadContext(
  tx: Transaction,
  projectId: ProjectId,
  before: Task | null,
  patch: TaskPatch,
  ids: NewRowIds,
): Promise<TaskContext> {
  const statuses = await statusesOf(tx, projectId);
  return {
    statuses: statuses.map((row) => ({
      id: StatusId.parse(row.id),
      type: row.type,
    })),
    labels: await labelPlacements(tx, patch.labelIds),
    actors: await actorRefs(tx, [
      before?.assigneeId,
      before?.delegateId,
      patch.assigneeId,
      patch.delegateId,
    ]),
    mentions: patch.handoffNote
      ? await resolveMentions(tx, patch.handoffNote)
      : [],
    at: ids.at,
    ids: { change: ids.change, comment: ids.comment },
  };
}

const dateOrNull = (iso: string | null) =>
  iso === null ? null : new Date(iso);

async function saveTaskWrite(
  tx: Transaction,
  { task: after, change, handoff }: TaskWrite,
  by: Writer,
  target: TaskTarget["kind"],
): Promise<void> {
  if (!change) return;
  const fields = {
    title: after.title,
    description: after.description,
    statusId: after.statusId,
    priority: after.priority,
    assigneeId: after.assigneeId,
    delegateId: after.delegateId,
    dueOn: after.dueOn,
    version: after.version,
    updatedAt: new Date(after.updatedAt),
    completedAt: dateOrNull(after.completedAt),
    canceledAt: dateOrNull(after.canceledAt),
  };
  if (target === "create") {
    await tx.insert(task).values({
      ...fields,
      id: after.id,
      projectId: after.projectId,
      number: after.number,
      creatorId: after.creatorId,
      createdAt: new Date(after.createdAt),
    });
  } else {
    await tx.update(task).set(fields).where(eq(task.id, after.id));
  }
  if (change.changes.labelIds) {
    await tx.delete(taskLabel).where(eq(taskLabel.taskId, after.id));
    if (after.labelIds.length > 0) {
      await tx
        .insert(taskLabel)
        .values(
          after.labelIds.map((labelId) => ({ taskId: after.id, labelId })),
        );
    }
  }
  await tx.insert(taskChange).values({
    id: change.id,
    taskId: change.taskId,
    actorId: change.actorId,
    changes: change.changes,
    createdAt: new Date(change.createdAt),
  });
  if (handoff) {
    await tx.insert(comment).values({
      id: handoff.id,
      taskId: handoff.taskId,
      authorId: handoff.authorId,
      authorKind: by.kind,
      type: handoff.type,
      changeId: handoff.changeId,
      body: handoff.body,
      createdAt: new Date(handoff.createdAt),
    });
  }
}

async function applyAndSave(
  tx: Transaction,
  target: TaskTarget,
  patch: TaskPatch,
  by: Writer,
  members: ReadonlySet<ActorId>,
  context: TaskContext,
): Promise<Refusable<TaskWrite, TaskRefusal>> {
  const write = applyTaskPatch(target, patch, by, members, context);
  if ("problem" in write) return { refusal: write };
  await saveTaskWrite(tx, write, by, target.kind);
  return { result: write, events: write.events };
}

export async function createTask(
  tx: Transaction,
  by: User,
  { projectId, ...patch }: CreateTask,
): Promise<Refusable<TaskWrite, TaskWriteRefusal>> {
  const lookup = await projectFor(tx, by, eq(project.id, projectId), "read");
  if ("problem" in lookup) return { refusal: { problem: "not-found" } };
  if (patch.statusId !== undefined) await lockTaskGraph(tx);
  const members = await lockActiveMembers(tx, projectId, handOffTargets(patch));
  const number = await allocateNumber(tx, projectId);
  const ids = await newRowIds(tx);
  const seed = {
    id: ids.task,
    identifier: TaskIdentifier.parse(`${lookup.found.row.key}-${number}`),
    projectId,
    number,
    creatorId: by.id,
  };
  return applyAndSave(
    tx,
    { kind: "create", seed },
    patch,
    by,
    members,
    await loadContext(tx, projectId, null, patch, ids),
  );
}

export async function updateTask(
  tx: Transaction,
  by: User,
  ref: TaskRef,
  patch: TaskPatch,
  expectedVersion: number | null,
): Promise<
  Refusable<
    TaskWrite,
    TaskWriteRefusal | { problem: "precondition-failed"; version: number }
  >
> {
  const located = await locateTask(tx, by, ref);
  if (!located) return { refusal: { problem: "not-found" } };
  if (patch.statusId !== undefined) await lockTaskGraph(tx);
  const members = await lockActiveMembers(
    tx,
    located.projectId,
    handOffTargets(patch),
  );
  const before = await lockTask(tx, located.id);
  if (expectedVersion !== null && expectedVersion !== before.version) {
    return {
      refusal: { problem: "precondition-failed", version: before.version },
    };
  }
  const ids = await newRowIds(tx);
  return applyAndSave(
    tx,
    { kind: "update", task: before },
    patch,
    by,
    members,
    await loadContext(tx, before.projectId, before, patch, ids),
  );
}

export async function setTaskArchived(
  tx: Transaction,
  by: User,
  ref: TaskRef,
  archived: boolean,
): Promise<Refusable<Task, { problem: "not-found" }>> {
  const located = await locateTask(tx, by, ref);
  if (!located) return { refusal: { problem: "not-found" } };
  const before = await lockTask(tx, located.id);
  const { at } = await newRowIds(tx);
  const { task: after, events } = archiveTask(before, archived, by, at);
  if (events.length > 0) {
    await tx
      .update(task)
      .set({
        archivedAt: dateOrNull(after.archivedAt),
        version: after.version,
        updatedAt: new Date(after.updatedAt),
      })
      .where(eq(task.id, after.id));
  }
  return { result: after, events };
}

export async function returnDelegatedTasks(
  tx: Transaction,
  departed: { id: string; handle: string },
  departure: Departure,
  projectId: ProjectId | null,
): Promise<NewEvent[]> {
  const rows = await tasksQuery(tx)
    .where(
      and(
        eq(task.delegateId, ActorId.parse(departed.id)),
        projectId === null ? undefined : eq(task.projectId, projectId),
      ),
    )
    .orderBy(asc(task.id))
    .for("update", { of: task });
  if (rows.length === 0) return [];
  const system = await systemActor(tx);
  const by: Writer = { id: ActorId.parse(system.id), kind: system.kind };
  const patch = departurePatch(departure, departed.handle);
  const events: NewEvent[] = [];
  for (const row of rows) {
    const before = toTask(row);
    const ids = await newRowIds(tx);
    const written = await applyAndSave(
      tx,
      { kind: "update", task: before },
      patch,
      by,
      new Set(),
      await loadContext(tx, before.projectId, before, patch, ids),
    );
    if ("refusal" in written) {
      throw new Error(
        `Returning ${before.identifier} to its assignee was refused: ${written.refusal.problem}`,
      );
    }
    events.push(...written.events);
  }
  return events;
}

const sortKeys = {
  updatedAt: {
    expression: sql`${task.updatedAt}`,
    cursorKey: z.iso.datetime(),
    keyOf: (row: TaskRow) => row.updatedAt.toISOString(),
    param: (key: string | number) => sql`${key}::timestamptz`,
  },
  createdAt: {
    expression: sql`${task.createdAt}`,
    cursorKey: z.iso.datetime(),
    keyOf: (row: TaskRow) => row.createdAt.toISOString(),
    param: (key: string | number) => sql`${key}::timestamptz`,
  },
  priority: {
    expression: sql`(CASE WHEN ${task.priority} = 0 THEN 5 ELSE ${task.priority} END)`,
    cursorKey: z.int(),
    keyOf: (row: TaskRow) => (row.priority === 0 ? 5 : row.priority),
    param: (key: string | number) => sql`${key}::integer`,
  },
} as const;

function sortOf(sort: TaskSort) {
  const descending = sort.startsWith("-");
  const name = (descending ? sort.slice(1) : sort) as keyof typeof sortKeys;
  return { descending, key: sortKeys[name] };
}

const TaskCursor = z.object({
  sort: z.string(),
  key: z.union([z.string(), z.number()]),
  id: TaskId,
});

type CursorStart =
  | { valid: true; after: { key: string | number; id: TaskId } | null }
  | { valid: false; errors: ValidationIssue[] };

function decodeTaskCursor(
  cursor: string | undefined,
  sort: TaskSort,
): CursorStart {
  if (cursor === undefined) return { valid: true, after: null };
  const invalid: CursorStart = {
    valid: false,
    errors: [
      {
        in: "query",
        pointer: "/cursor",
        detail: "Unknown cursor, or a cursor of another sort.",
      },
    ],
  };
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return invalid;
  }
  const parsed = TaskCursor.safeParse(decoded);
  if (!parsed.success || parsed.data.sort !== sort) return invalid;
  const key = sortOf(sort).key.cursorKey.safeParse(parsed.data.key);
  if (!key.success) return invalid;
  return { valid: true, after: { key: key.data, id: parsed.data.id } };
}

export type TaskPage = { data: Task[]; nextCursor: string | null };

export async function listTasks(
  db: Queryable,
  user: User,
  query: TaskListQuery,
): Promise<
  | TaskPage
  | { problem: "not-found" }
  | { problem: "validation"; errors: ValidationIssue[] }
> {
  const start = decodeTaskCursor(query.cursor, query.sort);
  if (!start.valid) return { problem: "validation", errors: start.errors };
  let inProject: SQL | undefined;
  if (query.project !== undefined) {
    const lookup = await projectFor(
      db,
      user,
      eq(project.key, query.project),
      "read",
    );
    if ("problem" in lookup) return { problem: "not-found" };
    inProject = eq(task.projectId, lookup.found.row.id);
  }
  const actorOf = (filter: ActorId | "me") =>
    filter === "me" ? user.id : filter;
  const { descending, key } = sortOf(query.sort);
  const after = start.after;
  const rows = await tasksQuery(db)
    .innerJoin(status, eq(status.id, task.statusId))
    .where(
      and(
        visibleTo(user),
        inProject,
        query.status === undefined
          ? undefined
          : eq(task.statusId, query.status),
        query.statusType === undefined
          ? undefined
          : eq(status.type, query.statusType),
        query.open === undefined
          ? undefined
          : query.open
            ? notInArray(status.type, resolvedTypes)
            : inArray(status.type, resolvedTypes),
        query.assignee === undefined
          ? undefined
          : eq(task.assigneeId, actorOf(query.assignee)),
        query.delegate === undefined
          ? undefined
          : eq(task.delegateId, actorOf(query.delegate)),
        query.holder === undefined
          ? undefined
          : eq(task.holderId, actorOf(query.holder)),
        query.label === undefined
          ? undefined
          : exists(
              db
                .select({ found: sql`1` })
                .from(taskLabel)
                .where(
                  and(
                    eq(taskLabel.taskId, task.id),
                    eq(taskLabel.labelId, query.label),
                  ),
                ),
            ),
        query.priority === undefined
          ? undefined
          : eq(task.priority, query.priority),
        query.updatedAfter === undefined
          ? undefined
          : gt(task.updatedAt, new Date(query.updatedAfter)),
        query.q === undefined
          ? undefined
          : sql`to_tsvector('simple', ${task.title} || ' ' || ${task.description}) @@ websearch_to_tsquery('simple', ${query.q})`,
        query.archived ? isNotNull(task.archivedAt) : isNull(task.archivedAt),
        after === null
          ? undefined
          : descending
            ? sql`(${key.expression}, ${task.id}) < (${key.param(after.key)}, ${after.id}::uuid)`
            : sql`(${key.expression}, ${task.id}) > (${key.param(after.key)}, ${after.id}::uuid)`,
      ),
    )
    .orderBy(
      ...(descending
        ? [desc(key.expression), desc(task.id)]
        : [asc(key.expression), asc(task.id)]),
    )
    .limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    data: items.map(toTask),
    nextCursor:
      rows.length > query.limit && last
        ? Buffer.from(
            JSON.stringify({
              sort: query.sort,
              key: key.keyOf(last),
              id: last.id,
            }),
          ).toString("base64url")
        : null,
  };
}
