import { isDeepStrictEqual } from "node:util";
import {
  type Actor,
  ActorId,
  ActorRef,
  type AgentTasksQuery,
  type ChildCounts,
  CommentId,
  type CreateTask,
  LabelGroupId,
  LabelId,
  ListedTask,
  matchExcerpt,
  type OutcomeId,
  ProjectId,
  PullRequestUrl,
  StatusId,
  StatusType,
  Task,
  type TaskArchiveState,
  type TaskChange,
  TaskChangeId,
  TaskId,
  TaskIdentifier,
  TaskListPage,
  type TaskListQuery,
  type TaskRef,
  type TaskReport,
  type TaskSort,
  type TeamViewType,
  taskIdentifierPattern,
  taskReportLimit,
  type UpdateTask,
  updatedDays,
  type ValidationIssue,
  ViewFilter,
  type ViewId,
  WorkspaceViewFilter,
  type WorkspaceViewPreview,
  withTeamId,
} from "@resolay/schema";
import {
  type AnyColumn,
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notExists,
  notInArray,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { toSnakeCase } from "drizzle-orm/casing";
import { z } from "zod";
import type { Reader } from "../auth/scopes.ts";
import { sha256 } from "../auth/secrets.ts";
import {
  type DependencyEdits,
  type DependencyField,
  type DependencyRefusal,
  edgeEdits,
} from "../domain/dependencies.ts";
import { lineExcerpt, parsedLength } from "../domain/excerpt.ts";
import {
  blockedState,
  type Dependent,
  type GraphNode,
  isResolved,
  noChildren,
  type ParentNode,
} from "../domain/graph.ts";
import { addressOf } from "../domain/pull-requests.ts";
import {
  automaticLinksAtMost,
  keepStrongest,
  type NamedKind,
  namesReadAtMost,
  type TaskNames,
} from "../domain/task-ids-in-pull-request.ts";
import { type Standing, withTimes } from "../domain/task-since.ts";
import {
  applyTaskPatch,
  archiveTask,
  type Departure,
  departurePatch,
  mentionedHandles,
  noGraph,
  statusAfterMove,
  statusForStage,
  type TaskContext,
  type TaskGraphContext,
  type TaskPatch,
  type TaskPlace,
  type TaskRefusal,
  type TaskTarget,
  type TaskWrite,
  type Writer,
} from "../domain/tasks.ts";
import { type NewEvent, type Refusable, systemActor } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import {
  type Database,
  one,
  type Queryable,
  readSnapshot,
  type Transaction,
} from "./client.ts";
import { editDependencies } from "./dependencies.ts";
import {
  confirmTaskTeam,
  holdEachTeam,
  holdTeams,
  retryTaskMove,
  TaskMoved,
} from "./held-teams.ts";
import { holdCallerRole, lockTaskGraph, lockTeams } from "./locks.ts";
import { readUndoneHandoffs } from "./notifications.ts";
import { shownTaskOutcome } from "./outcome-visibility.ts";
import { callerInSnapshot, participatingTeams } from "./outcomes.ts";
import {
  activeTeam,
  projectFor,
  projectKeyIs,
  pullRequestRulesOf,
  readsTeam,
  statusesOf,
  type TeamReader,
} from "./projects.ts";
import {
  addressToLink,
  linksOf,
  lockPullRequests,
  type PullRequestAt,
  pullRequestStateOf,
  saveLinks,
  saveStage,
  splitDraft,
  stageOf,
  wasRemoved,
} from "./pull-requests.ts";
import {
  actor,
  comment,
  dependency,
  label,
  labelGroup,
  notification,
  outcome,
  outcomeTeam,
  project,
  projectKey,
  projectMember,
  pullRequest,
  status,
  task,
  taskAlias,
  taskChange,
  taskDuplicate,
  taskLabel,
  taskPullRequest,
  taskRelation,
  taskSubscriber,
} from "./schema.ts";
import { manualKey } from "./task-order.ts";
import { readableView } from "./views.ts";

export type TaskWriteRefusal =
  | TaskRefusal
  | DependencyRefusal
  | { problem: "not-found" };

const resolvedTypes: StatusType[] = ["completed", "canceled"];
const openTasks = notInArray(status.type, resolvedTypes);
const unarchivedTasks = isNull(task.archivedAt);
export const holdsHandoff = (holder: ActorId) =>
  and(eq(task.holderId, holder), task.awaitsHolder, unarchivedTasks, openTasks);

const waitsOnBlocker = sql<boolean>`exists(select 1 from ${dependency} as edge join ${task} as blocker on blocker.id = edge.blocker_id join ${status} as blocker_status on blocker_status.id = blocker.status_id where edge.blocked_id = ${task.id} and blocker_status.type not in ('completed', 'canceled'))`;

export const isBlockedColumn = sql<boolean>`(${status.type} not in ('completed', 'canceled') and ${waitsOnBlocker})`;

const heldBefore = (field: "assigneeId" | "delegateId") =>
  sql`(select earlier.changes #>> ${sql.raw(`'{${field},to}'`)} from ${taskChange} as earlier where earlier.task_id = handed.task_id and earlier.relay and earlier.id < handed.id and earlier.changes ? ${sql.raw(`'${field}'`)} order by earlier.id desc limit 1)`;
const handedBackColumn = sql<boolean>`(${task.awaitsHolder} and exists(select 1 from (select * from ${taskChange} as relay where relay.task_id = ${task.id} and relay.relay and relay.created_at <= ${task.holderSince} order by relay.id desc limit 1) as handed join ${actor} as giver on giver.id = handed.actor_id where handed.created_at = ${task.holderSince} and giver.kind = 'agent' and giver.id::text = coalesce(handed.changes #>> '{delegateId,from}', ${heldBefore("delegateId")}, ${heldBefore("assigneeId")})))`;

const isWaitingColumn = sql<boolean>`(${task.awaitsHolder} and ${task.archivedAt} is null and (${status.type} in ('unstarted', 'started') or ${status.type} in ('backlog', 'triage') and ${handedBackColumn}) and not ${waitsOnBlocker})`;

const lastBlockerFinish = sql`(select max(coalesce(blocker.completed_at, blocker.canceled_at))
  from ${dependency} as edge join ${task} as blocker on blocker.id = edge.blocker_id
  where edge.blocked_id = ${task}.id
    and coalesce(blocker.completed_at, blocker.canceled_at) >= edge.created_at)`;

const waitingSinceColumn =
  sql<Date | null>`case when ${isWaitingColumn} then greatest(${task.statusSince}, ${task.holderSince}, (select max(${taskChange.createdAt}) from ${taskChange} where ${taskChange.taskId} = ${task.id} and ${taskChange.createdAt} > greatest(${task.statusSince}, ${task.holderSince}) and ${taskChange.changes} ? 'archivedAt'), ${lastBlockerFinish}) end`.mapWith(
    task.statusSince,
  );

const childCountsOf = (counted: SQL) =>
  sql<
    Partial<ChildCounts>
  >`(select coalesce(jsonb_object_agg(counted.type, counted.children), '{}'::jsonb) from (select child_status.type, count(*)::integer as children from ${task} as child join ${status} as child_status on child_status.id = child.status_id where child.parent_id = ${task.id} and ${counted} group by child_status.type) as counted)`;

const taskColumns = {
  id: task.id,
  projectId: task.projectId,
  outcomeId: task.outcomeId,
  key: project.key,
  number: task.number,
  title: task.title,
  description: task.description,
  statusId: task.statusId,
  statusType: status.type,
  priority: task.priority,
  assigneeId: task.assigneeId,
  delegateId: task.delegateId,
  holderId: task.holderId,
  creatorId: task.creatorId,
  parentId: task.parentId,
  waitsOnBlocker,
  labelIds: sql<
    string[]
  >`array(select ${taskLabel.labelId} from ${taskLabel} where ${taskLabel.taskId} = ${task.id} order by ${taskLabel.labelId})`,
  pullRequestCount: sql<number>`(select count(*)::integer from ${taskPullRequest} where ${taskPullRequest.taskId} = ${task.id})`,
  dueOn: task.dueOn,
  version: task.version,
  createdAt: task.createdAt,
  updatedAt: task.updatedAt,
  completedAt: task.completedAt,
  canceledAt: task.canceledAt,
  archivedAt: task.archivedAt,
  since: {
    statusSince: task.statusSince,
    holderSince: task.holderSince,
    awaitsHolder: task.awaitsHolder,
    handedBack: handedBackColumn,
  },
};

function tasksQuery<Extra extends Record<string, SQL | SQL.Aliased>>(
  db: Queryable,
  extra?: Extra,
  reader?: TeamReader,
) {
  return db
    .select({
      ...taskColumns,
      outcomeId: reader ? shownTaskOutcome(db, reader) : taskColumns.outcomeId,
      childCounts: childCountsOf(
        reader
          ? readsTeam(reader, sql`child.project_id`)
          : sql`child.project_id = ${task.projectId}`,
      ),
      ...(extra as Extra),
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(status, eq(status.id, task.statusId))
    .$dynamic();
}

type TaskRow = Awaited<
  ReturnType<typeof tasksQuery<Record<never, never>>>
>[number];

type ReadTaskRow = TaskRow & { waitingSince: Date | null };

const isoOrNull = (date: Date | null) => date?.toISOString() ?? null;

const pullRequestStateColumn = (db: Queryable) =>
  sql<string | null>`(${pullRequestStateOf(db, task.id)})`;

export function toTask(
  row: TaskRow & { pullRequestState?: string | null },
): Task {
  return Task.parse({
    ...row,
    ...splitDraft(row.pullRequestState),
    identifier: `${row.key}-${row.number}`,
    isBlocked: blockedState(row.statusType, row.waitsOnBlocker),
    childCounts: { ...noChildren, ...row.childCounts },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: isoOrNull(row.completedAt),
    canceledAt: isoOrNull(row.canceledAt),
    archivedAt: isoOrNull(row.archivedAt),
  });
}

function standingOf({ statusType, since }: TaskRow): Standing {
  return {
    statusType,
    statusSince: since.statusSince.toISOString(),
    holderSince: isoOrNull(since.holderSince),
    awaitsHolder: since.awaitsHolder,
    handedBack: since.handedBack,
  };
}

function toReadTask({ waitingSince, ...row }: ReadTaskRow): Task {
  return withTimes(
    {
      ...toTask(row),
      ...(waitingSince && { waitingSince: waitingSince.toISOString() }),
    },
    standingOf(row),
  );
}

const nodeColumns = {
  id: task.id,
  projectId: task.projectId,
  outcomeId: task.outcomeId,
  key: project.key,
  number: task.number,
  statusType: status.type,
};

function nodesQuery(db: Queryable) {
  return db
    .select(nodeColumns)
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(status, eq(status.id, task.statusId));
}

function toNode(row: {
  id: TaskId;
  projectId: ProjectId;
  outcomeId: OutcomeId | null;
  key: string;
  number: number;
  statusType: StatusType;
}): GraphNode {
  return {
    id: row.id,
    identifier: TaskIdentifier.parse(`${row.key}-${row.number}`),
    projectId: row.projectId,
    outcomeId: row.outcomeId,
    statusType: row.statusType,
  };
}

function refCondition(ref: TaskRef): SQL {
  const identifier = taskIdentifierPattern.exec(ref);
  if (!identifier) return eq(task.id, TaskId.parse(ref));
  const [, key = "", number = ""] = identifier;
  return inArray(
    task.id,
    sql`(select ${taskAlias.taskId} from ${taskAlias} join ${projectKey} on ${projectKey.projectId} = ${taskAlias.projectId} where ${projectKey.key} = ${key} and ${taskAlias.number} = ${Number(number)})`,
  );
}

export function visibleTo(
  reader: TeamReader,
  projectId: AnyColumn = task.projectId,
): SQL {
  return readsTeam(reader, projectId);
}

export function readableBy(reader: TeamReader): SQL<boolean> {
  return sql<boolean>`${visibleTo(reader)}`;
}

export async function taskById(
  db: Queryable,
  id: TaskId,
  childCounts?: ChildCounts,
): Promise<Task> {
  const extra = childCounts && {
    childCounts: sql<ChildCounts>`${JSON.stringify(childCounts)}::jsonb`,
  };
  return toTask(one(await tasksQuery(db, extra).where(eq(task.id, id))));
}

export async function readTasks(
  db: Queryable,
  caller: Caller,
  condition: SQL | undefined,
): Promise<Task[]> {
  const rows = await tasksQuery(
    db,
    {
      pullRequestState: pullRequestStateColumn(db),
      waitingSince: waitingSinceColumn,
    },
    caller,
  ).where(and(condition, visibleTo(caller, project.id)));
  return rows.map(toReadTask);
}

function duplicateIdentifiers(caller: Caller, incoming = false) {
  const { sourceId, targetId } = taskDuplicate;
  return sql`select other_team.key || '-' || other.number from ${taskDuplicate}
    join ${task} as other on other.id = ${incoming ? sourceId : targetId}
    join ${project} as other_team on other_team.id = other.project_id
    where ${incoming ? targetId : sourceId} = ${task.id}
    and ${readsTeam(caller, sql`other.project_id`)}`;
}

const duplicateOf = (caller: Caller) =>
  sql<TaskIdentifier | null>`(${duplicateIdentifiers(caller)})`;

export async function taskDetail(db: Queryable, caller: Caller, ref: TaskRef) {
  const [row] = await tasksQuery(
    db,
    {
      pullRequestState: pullRequestStateColumn(db),
      waitingSince: waitingSinceColumn,
      duplicateOf: duplicateOf(caller),
      duplicates: sql<
        TaskIdentifier[]
      >`array(${duplicateIdentifiers(caller, true)} order by other.id)`,
    },
    caller,
  ).where(and(refCondition(ref), visibleTo(caller, project.id)));
  return (
    row && {
      ...toReadTask(row),
      duplicateOf: row.duplicateOf,
      duplicates: row.duplicates,
    }
  );
}

export async function findTask(
  db: Queryable,
  caller: Caller,
  ref: TaskRef,
  storedTeam?: ProjectId,
): Promise<Task | null> {
  const condition = refCondition(ref);
  const [found] = await readTasks(
    db,
    caller,
    storedTeam
      ? and(condition, activeTeam(sql`${storedTeam}::uuid`))
      : condition,
  );
  return found ?? null;
}

export async function locateTask(db: Queryable, reader: Reader, ref: TaskRef) {
  const { id, projectId, assigneeId } = task;
  const [row] = await db
    .select({ id, projectId, assigneeId })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(and(refCondition(ref), visibleTo(reader)));
  return row ?? null;
}

export async function locateCurrentTask(
  db: Queryable,
  reader: Reader,
  ref: TaskRef,
) {
  const current = await callerInSnapshot(db, reader);
  return current && locateTask(db, current, ref);
}

async function withParent(
  tx: Transaction,
  reader: Reader,
  { parentId, ...request }: Omit<UpdateTask, "projectId" | DependencyField>,
): Promise<TaskPatch | null> {
  if (parentId === undefined) return request;
  if (parentId === null) return { ...request, parentId };
  const parent = await locateTask(tx, reader, parentId);
  return parent && { ...request, parentId: parent.id };
}

async function locateDependencyEdits(
  tx: Transaction,
  reader: Reader,
  edits: DependencyEdits,
): Promise<{ located: DependencyEdits; counterparts: TaskId[] } | null> {
  const located: DependencyEdits = {};
  const counterparts: TaskId[] = [];
  for (const [field, refs] of Object.entries(edits) as [
    DependencyField,
    TaskRef[] | undefined,
  ][]) {
    if (refs === undefined) continue;
    const ids: TaskId[] = [];
    for (const ref of refs) {
      const found = await locateTask(tx, reader, ref);
      if (!found) return null;
      ids.push(found.id);
    }
    located[field] = ids;
    counterparts.push(...ids);
  }
  return { located, counterparts };
}

async function withDependencyEdits(
  tx: Transaction,
  caller: Reader,
  taskId: TaskId,
  located: DependencyEdits,
  written: { result: TaskWrite; events: NewEvent[] },
  movedEvents: readonly NewEvent[] = [],
  movedIds: readonly TaskId[] = [],
): Promise<Refusable<TaskWrite, TaskWriteRefusal>> {
  const edited = await editDependencies(tx, caller, edgeEdits(taskId, located));
  if ("refusal" in edited) return edited;
  const later = [...movedEvents, ...edited.events];
  if (later.length === 0 && movedIds.length === 0) return written;
  const countsInTeam = childCountsOf(sql`child.project_id = ${task.projectId}`);
  const rows =
    movedIds.length === 0
      ? []
      : await tx
          .select({
            id: task.id,
            projectId: task.projectId,
            childCounts: sql<Partial<ChildCounts>>`${countsInTeam}`,
          })
          .from(task)
          .where(sql`${task.id} = any(${sql.param(movedIds)}::uuid[])`);
  const moved = new Map(
    rows.map(({ id, projectId, childCounts }) => [
      id,
      { projectId, childCounts: { ...noChildren, ...childCounts } },
    ]),
  );
  const events = [...written.events, ...later];
  for (const event of events) {
    const destination = event.taskId && moved.get(event.taskId);
    if (
      destination &&
      destination.projectId === event.projectId &&
      "object" in event.data &&
      "childCounts" in event.data.object
    ) {
      event.data.object.childCounts = destination.childCounts;
    }
  }
  const childCounts = moved.get(taskId)?.childCounts;
  const current =
    later.length > 0
      ? await taskById(tx, taskId, childCounts)
      : {
          ...written.result.task,
          childCounts: childCounts ?? written.result.task.childCounts,
        };
  return { result: { ...written.result, task: current }, events };
}

async function lineOf(tx: Transaction, parentId: TaskId): Promise<TaskId[]> {
  const { rows } = await tx.execute<{ id: string }>(
    sql`WITH RECURSIVE line(id, parent_id) AS (SELECT id, parent_id FROM ${task} WHERE id = ${parentId} UNION SELECT up.id, up.parent_id FROM ${task} AS up JOIN line ON up.id = line.parent_id) SELECT id FROM line`,
  );
  return rows.map((row) => TaskId.parse(row.id));
}

async function parentNode(
  tx: Transaction,
  parentId: TaskId,
): Promise<ParentNode> {
  const parent = await taskById(tx, parentId);
  const children = await nodesQuery(tx)
    .where(eq(task.parentId, parentId))
    .orderBy(asc(task.id));
  return { task: parent, children: children.map(toNode) };
}

export async function dependentsWhere(
  db: Queryable,
  condition: SQL,
): Promise<Dependent[]> {
  const rows = await tasksQuery(db).where(condition).orderBy(asc(task.id));
  if (rows.length === 0) return [];
  const blockers = await db
    .select({ blockedId: dependency.blockedId, ...nodeColumns })
    .from(dependency)
    .innerJoin(task, eq(task.id, dependency.blockerId))
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(status, eq(status.id, task.statusId))
    .where(
      inArray(
        dependency.blockedId,
        rows.map((row) => row.id),
      ),
    )
    .orderBy(asc(dependency.blockerId));
  const byBlocked = Map.groupBy(blockers, (row) => row.blockedId);
  return rows.map((row) => ({
    task: toTask(row),
    statusType: row.statusType,
    blockers: (byBlocked.get(row.id) ?? []).map(toNode),
  }));
}

function dependentsOf(
  tx: Transaction,
  blockerId: TaskId,
): Promise<Dependent[]> {
  return dependentsWhere(
    tx,
    inArray(
      task.id,
      tx
        .select({ id: dependency.blockedId })
        .from(dependency)
        .where(eq(dependency.blockerId, blockerId)),
    ),
  );
}

type LoadedTask = { task: Task; standing: Standing; waitsOnBlocker: boolean };

function toLoaded(row: TaskRow): LoadedTask {
  return {
    task: toTask(row),
    standing: standingOf(row),
    waitsOnBlocker: row.waitsOnBlocker,
  };
}

async function graphContext(
  tx: Transaction,
  before: LoadedTask | null,
  patch: TaskPatch,
  moved: boolean,
): Promise<TaskGraphContext> {
  const statusMoves =
    before !== null && (moved || patch.statusId !== undefined);
  return {
    waitsOnBlocker: before?.waitsOnBlocker ?? false,
    parentLine: patch.parentId ? await lineOf(tx, patch.parentId) : [],
    parent:
      statusMoves && before.task.parentId
        ? await parentNode(tx, before.task.parentId)
        : null,
    dependents: statusMoves ? await dependentsOf(tx, before.task.id) : [],
  };
}

export async function lockTaskRows(
  tx: Queryable,
  ids: readonly TaskId[],
  strength: "update" | "share" | "key share",
): Promise<void> {
  await tx
    .select({ id: task.id })
    .from(task)
    .where(inArray(task.id, [...ids]))
    .orderBy(asc(task.id))
    .for(strength);
}

const allActiveChildrenIn = (parentId: SQLWrapper, team: SQLWrapper) =>
  sql`NOT EXISTS (SELECT 1 FROM ${task} AS sibling WHERE sibling.parent_id = ${parentId} AND sibling.archived_at IS NULL AND sibling.project_id <> ${team})`;

const moveChildCounts = (destination: ProjectId) =>
  childCountsOf(
    sql`(child.project_id = ${destination} or (child.archived_at is null and ${allActiveChildrenIn(task.id, task.projectId)}))`,
  );

async function loadTask(
  tx: Transaction,
  id: TaskId,
  destination?: ProjectId,
): Promise<LoadedTask> {
  const childCounts = destination && moveChildCounts(destination);
  const query = tasksQuery(tx, childCounts && { childCounts });
  return toLoaded(one(await query.where(eq(task.id, id))));
}

async function lockTask(tx: Transaction, id: TaskId): Promise<LoadedTask> {
  await lockTaskRows(tx, [id], "update");
  return loadTask(tx, id);
}

async function subTasksMovingWith(
  tx: Transaction,
  rootId: TaskId,
  source: ProjectId,
): Promise<TaskId[]> {
  const together = allActiveChildrenIn(sql`child.parent_id`, sql`${source}`);
  const { rows } = await tx.execute<{ id: string }>(
    sql`WITH RECURSIVE moving(id, depth) AS (SELECT ${rootId}::uuid, 0 UNION ALL SELECT child.id, moving.depth + 1 FROM ${task} AS child JOIN moving ON child.parent_id = moving.id WHERE child.archived_at IS NULL AND ${together}) SELECT id FROM moving WHERE depth > 0 ORDER BY depth, id`,
  );
  return rows.map((row) => TaskId.parse(row.id));
}

async function writtenPeople(
  tx: Transaction,
  { assigneeId, delegateId, description, handoffNote }: Partial<UpdateTask>,
) {
  const actorIds = [assigneeId, delegateId].flatMap((id) => id ?? []);
  const described = await resolveMentions(tx, description ?? "");
  const handedOff = await resolveMentions(tx, handoffNote ?? "");
  const mentions = (before = ""): Mentions => ({
    handoffMentions: [...handedOff.values()],
    newDescriptionMentions: newlyMentioned(before, described),
  });
  const people = [...actorIds, ...described.values(), ...handedOff.values()];
  return { actorIds, mentions, people };
}

async function teamsOfTasks(
  tx: Transaction,
  ids: readonly (TaskId | null | undefined)[],
): Promise<ProjectId[]> {
  const named = ids.flatMap((id) => id ?? []);
  if (named.length === 0) return [];
  const teams = tx.selectDistinct({ id: task.projectId }).from(task);
  const rows = await teams.where(inArray(task.id, named));
  return rows.map((row) => row.id);
}

function membershipsOf(teamId: ProjectId, actorIds?: readonly ActorId[]) {
  return and(
    eq(projectMember.projectId, teamId),
    actorIds && inArray(projectMember.actorId, [...actorIds]),
  );
}

async function allocatePlace(
  tx: Transaction,
  projectId: ProjectId,
  count = 1,
): Promise<TaskPlace> {
  const { key, number } = one(
    await tx
      .update(project)
      .set({ nextNumber: sql`${project.nextNumber} + ${count}` })
      .where(eq(project.id, projectId))
      .returning({
        key: project.key,
        number: sql<number>`${project.nextNumber} - ${count}`,
      }),
  );
  return {
    projectId,
    number,
    identifier: TaskIdentifier.parse(`${key}-${number}`),
  };
}

const MoveRowIds = z.object({
  change: TaskChangeId,
  at: z.coerce.number().transform((ms) => new Date(ms).toISOString()),
});
const NewRowIds = MoveRowIds.extend({ task: TaskId, comment: CommentId });
type NewRowIds = z.infer<typeof NewRowIds>;

async function newRowIds(tx: Transaction): Promise<NewRowIds> {
  const { rows } = await tx.execute(
    sql`SELECT uuidv7() AS task, uuidv7() AS change, uuidv7() AS comment, (extract(epoch from date_trunc('milliseconds', clock_timestamp())) * 1000)::bigint AS at`,
  );
  return NewRowIds.parse(rows[0]);
}

export async function actorRefs(
  tx: Queryable,
  ids: readonly (ActorId | null | undefined)[],
): Promise<Map<ActorId, ActorRef>> {
  const wanted = [...new Set(ids)].flatMap((id) => (id ? [id] : []));
  if (wanted.length === 0) return new Map();
  const wantedIds = sql`${actor.id} = any(${sql.param(wanted)}::uuid[])`;
  const rows = await tx
    .select({
      id: actor.id,
      kind: actor.kind,
      handle: actor.handle,
      displayName: actor.displayName,
    })
    .from(actor)
    .where(and(wantedIds, ne(actor.kind, "system")));
  return new Map(
    rows.map((row) => [ActorId.parse(row.id), ActorRef.parse(row)]),
  );
}

type Mentions = Pick<TaskContext, "handoffMentions" | "newDescriptionMentions">;

export async function resolveMentions(
  db: Queryable,
  body: string,
): Promise<Map<string, ActorId>> {
  const handles = mentionedHandles(body);
  if (handles.length === 0) return new Map();
  const rows = await db
    .select({ id: actor.id, handle: actor.handle })
    .from(actor)
    .where(and(inArray(actor.handle, handles), ne(actor.kind, "system")));
  rows.sort((a, b) => handles.indexOf(a.handle) - handles.indexOf(b.handle));
  return new Map(rows.map((row) => [row.handle, ActorId.parse(row.id)]));
}

function newlyMentioned(
  before: string,
  after: ReadonlyMap<string, ActorId>,
): ActorId[] {
  const earlier = new Set(mentionedHandles(before));
  return [...after].flatMap(([handle, id]) => (earlier.has(handle) ? [] : id));
}

type Placements = TaskContext["labels"];

async function labelPlacements(
  tx: Transaction,
  ids: readonly LabelId[] | undefined,
  lock: "lock" | "read",
): Promise<Placements> {
  if (!ids || ids.length === 0) return new Map();
  const query = tx
    .select({
      id: label.id,
      projectId: label.projectId,
      groupId: label.groupId,
    })
    .from(label)
    .where(sql`${label.id} = any(${sql.param([...new Set(ids)])}::uuid[])`)
    .orderBy(asc(label.id));
  const rows = lock === "lock" ? await query.for("key share") : await query;
  if (lock === "lock") {
    const groups = rows.flatMap(({ groupId }) => groupId ?? []);
    if (groups.length > 0)
      await tx
        .select({ id: labelGroup.id })
        .from(labelGroup)
        .where(inArray(labelGroup.id, groups))
        .orderBy(asc(labelGroup.id))
        .for("key share");
  }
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

async function lockOutcomeAtDestination(
  tx: Transaction,
  teamId: ProjectId,
  id: OutcomeId | null | undefined,
  mode: "link" | "carry",
): Promise<TaskContext["outcome"]> {
  if (!id) return null;
  const [requestedOutcome] =
    mode === "link"
      ? await tx
          .select({ archivedAt: outcome.archivedAt })
          .from(outcome)
          .where(eq(outcome.id, id))
          .for("share")
      : [];
  if (mode === "link" && !requestedOutcome) return null;
  const [participation] = await tx
    .select({ teamId: outcomeTeam.teamId })
    .from(outcomeTeam)
    .where(and(eq(outcomeTeam.outcomeId, id), eq(outcomeTeam.teamId, teamId)))
    .for("key share");
  return participation
    ? { id, archived: Boolean(requestedOutcome?.archivedAt) }
    : null;
}

async function loadContext(
  tx: Transaction,
  projectId: ProjectId,
  before: LoadedTask | null,
  patch: TaskPatch,
  labels: Placements,
  ids: NewRowIds,
  linkedOutcome: TaskContext["outcome"],
): Promise<Omit<TaskContext, keyof Mentions>> {
  const source = before?.task.projectId ?? projectId;
  const moved = source !== projectId;
  const statuses = [
    ...(await statusesOf(tx, projectId)),
    ...(moved ? await statusesOf(tx, source) : []),
  ];
  return {
    outcome: linkedOutcome,
    statuses: statuses.map((row) => ({
      id: StatusId.parse(row.id),
      projectId: row.projectId,
      name: row.name,
      type: row.type,
    })),
    labels:
      moved && before
        ? new Map([
            ...(await labelPlacements(tx, before.task.labelIds, "read")),
            ...labels,
          ])
        : labels,
    actors: await actorRefs(tx, [
      before?.task.assigneeId,
      before?.task.delegateId,
      patch.assigneeId,
      patch.delegateId,
    ]),
    graph: await graphContext(tx, before, patch, moved),
    at: ids.at,
    ids: { change: ids.change, comment: ids.comment },
  };
}

export async function insertTaskChanges(
  tx: Transaction,
  changes: readonly TaskChange[],
): Promise<void> {
  await tx.insert(taskChange).values(
    changes.map((change) => ({
      id: change.id,
      taskId: change.taskId,
      actorId: change.actorId,
      changes: change.changes,
      createdAt: new Date(change.createdAt),
    })),
  );
}

const dateOrNull = (iso: string | null) =>
  iso === null ? null : new Date(iso);

async function saveTaskWrite(
  tx: Transaction,
  { task: after, standing, change, handoff, events }: TaskWrite,
  by: Writer,
  target: TaskTarget["kind"],
): Promise<void> {
  if (events.length === 0) return;
  const changes = change?.changes ?? {};
  const fields = {
    title: after.title,
    description: after.description,
    statusId: after.statusId,
    priority: after.priority,
    assigneeId: after.assigneeId,
    delegateId: after.delegateId,
    parentId: after.parentId,
    dueOn: after.dueOn,
    ...(target === "create" || changes.outcomeId
      ? { outcomeId: after.outcomeId }
      : {}),
    version: after.version,
    updatedAt: new Date(after.updatedAt),
    completedAt: dateOrNull(after.completedAt),
    canceledAt: dateOrNull(after.canceledAt),
    statusSince: new Date(standing.statusSince),
    holderSince: dateOrNull(standing.holderSince),
    awaitsHolder: standing.awaitsHolder,
  };
  const place = {
    projectId: after.projectId,
    number: after.number,
  };
  if (target === "create" || changes.projectId) {
    await tx.insert(taskAlias).values({ ...place, taskId: after.id });
  }
  if (target === "create") {
    await tx.insert(task).values({
      ...fields,
      ...place,
      id: after.id,
      creatorId: after.creatorId,
      createdAt: new Date(after.createdAt),
    });
  } else {
    await tx
      .update(task)
      .set({ ...fields, ...place })
      .where(eq(task.id, after.id));
  }
  const labels = changes.labelIds;
  if (labels) {
    const previous = labels.from ?? [];
    const removed = previous.filter((id) => !labels.to.includes(id));
    const added = labels.to.filter((id) => !previous.includes(id));
    if (removed.length > 0) {
      await tx
        .delete(taskLabel)
        .where(
          and(
            eq(taskLabel.taskId, after.id),
            inArray(taskLabel.labelId, removed),
          ),
        );
    }
    if (added.length > 0) {
      await tx
        .insert(taskLabel)
        .values(added.map((labelId) => ({ taskId: after.id, labelId })));
    }
  }
  if (change) await insertTaskChanges(tx, [change]);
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
  context: Omit<TaskContext, keyof Mentions>,
  extra: Mentions & Pick<TaskContext, "links" | "visitors" | "movedBy">,
): Promise<Refusable<TaskWrite, TaskRefusal>> {
  const write = applyTaskPatch(target, patch, by, members, {
    ...context,
    ...extra,
  });
  if ("problem" in write) return { refusal: write };
  await saveTaskWrite(tx, write, by, target.kind);
  return { result: write, events: write.events };
}

async function writeTask(
  tx: Transaction,
  before: LoadedTask,
  patch: TaskPatch,
  by: Writer,
  members: ReadonlySet<ActorId>,
  labels: Placements,
  mentions: Mentions,
  destination?: TaskPlace,
  linkedOutcome: TaskContext["outcome"] = null,
  extra?: Pick<TaskContext, "links" | "visitors" | "movedBy">,
): Promise<Refusable<TaskWrite, TaskRefusal>> {
  const ids = await newRowIds(tx);
  const projectId = destination?.projectId ?? before.task.projectId;
  const { task: stored, standing } = before;
  return applyAndSave(
    tx,
    {
      kind: "update",
      task: stored,
      standing,
      ...(destination && { destination }),
    },
    patch,
    by,
    members,
    await loadContext(tx, projectId, before, patch, labels, ids, linkedOutcome),
    { ...extra, ...mentions },
  );
}

async function writeTaskOrThrow(
  tx: Transaction,
  before: LoadedTask,
  patch: TaskPatch,
  by: Writer,
  members: ReadonlySet<ActorId>,
  extra?: Pick<TaskContext, "movedBy">,
  destination?: TaskPlace,
  linkedOutcome?: TaskContext["outcome"],
): Promise<NewEvent[]> {
  const written = await writeTask(
    tx,
    before,
    patch,
    by,
    members,
    await labelPlacements(tx, patch.labelIds, "read"),
    (await writtenPeople(tx, patch)).mentions(before.task.description),
    destination,
    linkedOutcome,
    extra,
  );
  if ("refusal" in written) {
    throw new Error(
      `The server's own write to ${before.task.identifier} was refused: ${written.refusal.problem}`,
    );
  }
  return written.events;
}

async function writeEachTask(
  tx: Transaction,
  where: SQL,
  patchOf: (before: Task) => TaskPatch | Promise<TaskPatch>,
  by: Writer,
  alsoLock?: SQL,
): Promise<NewEvent[]> {
  const targets = await tx
    .select({ id: task.id, writes: sql<boolean>`(${where})` })
    .from(task)
    .where(or(where, alsoLock))
    .orderBy(asc(task.id))
    .for("update");
  const events: NewEvent[] = [];
  for (const { id, writes } of targets) {
    if (!writes) continue;
    const before = await lockTask(tx, id);
    events.push(
      ...(await writeTaskOrThrow(
        tx,
        before,
        await patchOf(before.task),
        by,
        new Set(),
      )),
    );
  }
  return events;
}

async function moveSubTasksInOrder(
  tx: Transaction,
  ids: readonly TaskId[],
  by: Writer,
  members: ReadonlySet<ActorId>,
  destinationId: ProjectId,
  outcomes: ReadonlyMap<OutcomeId, TaskContext["outcome"]>,
): Promise<NewEvent[]> {
  const events: NewEvent[] = [];
  for (const id of ids) {
    const before = await loadTask(tx, id, destinationId);
    const place = await allocatePlace(tx, destinationId);
    events.push(
      ...(await writeTaskOrThrow(
        tx,
        before,
        {},
        by,
        members,
        undefined,
        place,
        before.task.outcomeId ? outcomes.get(before.task.outcomeId) : null,
      )),
    );
  }
  return events;
}

const subTaskMoveFields = new Set([
  "projectId",
  "identifier",
  "statusId",
  "outcomeId",
  "assigneeId",
  "delegateId",
  "labelIds",
]);

async function saveSubTaskMoves(tx: Transaction, writes: readonly TaskWrite[]) {
  const rows = writes.map(({ task: after, standing, change }) => {
    const unsupported = Object.keys(change?.changes ?? {}).find(
      (key) => !subTaskMoveFields.has(key),
    );
    if (unsupported)
      throw new Error(`Unsupported sub-task move field: ${unsupported}`);
    return {
      id: after.id,
      project_id: after.projectId,
      number: after.number,
      status_id: after.statusId,
      outcome_id: after.outcomeId,
      assignee_id: after.assigneeId,
      delegate_id: after.delegateId,
      version: after.version,
      updated_at: after.updatedAt,
      completed_at: after.completedAt,
      canceled_at: after.canceledAt,
      status_since: standing.statusSince,
      holder_since: standing.holderSince,
      awaits_holder: standing.awaitsHolder,
    };
  });
  const moved = sql`jsonb_populate_recordset(null::task, ${JSON.stringify(rows)}::jsonb)`;
  await tx.execute(sql`insert into ${taskAlias} (project_id, number, task_id)
    select project_id, number, id from ${moved}`);
  await tx.execute(sql`update ${task} set
    project_id = moved.project_id, number = moved.number, status_id = moved.status_id,
    outcome_id = moved.outcome_id, assignee_id = moved.assignee_id, delegate_id = moved.delegate_id,
    version = moved.version, updated_at = moved.updated_at, completed_at = moved.completed_at,
    canceled_at = moved.canceled_at, status_since = moved.status_since,
    holder_since = moved.holder_since, awaits_holder = moved.awaits_holder
    from ${moved} as moved where ${task.id} = moved.id`);
  const removed = writes.flatMap(({ task: after, change }) =>
    (change?.changes.labelIds?.from ?? [])
      .filter((id) => !after.labelIds.includes(id))
      .map((labelId) => ({ task_id: after.id, label_id: labelId })),
  );
  if (removed.length > 0) {
    await tx.execute(sql`with removed as materialized (
      select old.task_id, old.label_id from ${taskLabel} as old join
      jsonb_populate_recordset(null::task_label, ${JSON.stringify(removed)}::jsonb) with ordinality as wanted
      using (task_id, label_id) order by wanted.ordinality for update of old
    ) delete from ${taskLabel} using removed
      where ${taskLabel.taskId} = removed.task_id and ${taskLabel.labelId} = removed.label_id`);
  }
  const changes = writes.flatMap(({ change }) => (change ? toRow(change) : []));
  await tx.execute(sql`insert into ${taskChange} (id, task_id, actor_id, changes, created_at)
    select id, task_id, actor_id, changes, created_at
    from jsonb_populate_recordset(null::task_change, ${JSON.stringify(changes)}::jsonb)`);
}

const toRow = (value: object) =>
  Object.fromEntries(
    Object.entries(value).map(([key, field]) => [toSnakeCase(key), field]),
  );

async function moveSubTasks(
  tx: Transaction,
  ids: readonly TaskId[],
  by: Writer,
  members: ReadonlySet<ActorId>,
  destinationId: ProjectId,
  outcomes: ReadonlyMap<OutcomeId, TaskContext["outcome"]>,
): Promise<NewEvent[]> {
  if (ids.length === 0) return [];
  const rows = await tasksQuery(tx, {
    childCounts: moveChildCounts(destinationId),
  })
    .where(inArray(task.id, [...ids]))
    .orderBy(sql`array_position(${sql.param(ids)}::uuid[], ${task.id})`);
  const source = rows[0]?.projectId;
  if (!source || rows.length !== ids.length)
    throw new Error("A moving sub-task was not loaded");
  const statuses = await tx
    .select({
      id: sql`${status.id}`.mapWith(StatusId.parse),
      projectId: status.projectId,
      name: status.name,
      type: status.type,
    })
    .from(status)
    .where(inArray(status.projectId, [destinationId, source]))
    .orderBy(asc(status.position), asc(status.id));
  const options = statuses.filter((row) => row.projectId === destinationId);
  const mover = members.has(by.id) ? "member" : "outsider";
  const chosen = new Set(rows.map((row) => row.statusId));
  const resolves = statuses.some(
    (from) =>
      chosen.has(from.id) &&
      !isResolved(from.type) &&
      isResolved(statusAfterMove(from, options, mover)?.type ?? from.type),
  );
  if (resolves)
    return moveSubTasksInOrder(tx, ids, by, members, destinationId, outcomes);
  const labels = await labelPlacements(
    tx,
    rows.flatMap((row) => row.labelIds.map((id) => LabelId.parse(id))),
    "read",
  );
  const actors = await actorRefs(
    tx,
    rows.flatMap((row) => [row.assigneeId, row.delegateId]),
  );
  const place = await allocatePlace(tx, destinationId, ids.length);
  const key = place.identifier.slice(0, place.identifier.lastIndexOf("-"));
  const { rows: stamps } = await tx.execute(
    sql`SELECT uuidv7() AS change, (extract(epoch from date_trunc('milliseconds', clock_timestamp())) * 1000)::bigint AS at FROM generate_series(1, ${ids.length})`,
  );
  const writes = rows.map((row, index) => {
    const { waitsOnBlocker, ...before } = toLoaded(row);
    const number = place.number + index;
    const destination = {
      projectId: destinationId,
      number,
      identifier: TaskIdentifier.parse(`${key}-${number}`),
    };
    const { at, ...rowIds } = MoveRowIds.parse(stamps[index]);
    const target = { kind: "update" as const, ...before, destination };
    const write = applyTaskPatch(target, {}, by, members, {
      statuses,
      labels,
      actors,
      at,
      ids: rowIds,
      outcome: (row.outcomeId && outcomes.get(row.outcomeId)) ?? null,
      handoffMentions: [],
      newDescriptionMentions: [],
      graph: { ...noGraph, waitsOnBlocker },
    });
    if ("problem" in write) {
      throw new Error(
        `The server's own write to ${before.task.identifier} was refused: ${write.problem}`,
      );
    }
    return write;
  });
  await saveSubTaskMoves(tx, writes);
  return writes.flatMap((write) => write.events);
}

export function moveTasksOfStatus(
  tx: Transaction,
  by: Actor,
  from: StatusId,
  to: StatusId,
): Promise<NewEvent[]> {
  return writeEachTask(
    tx,
    eq(task.statusId, from),
    () => ({ statusId: to }),
    by,
  );
}

export function replaceLabelOnTasks(
  tx: Transaction,
  by: Actor,
  from: readonly LabelId[],
  to: LabelId | null,
): Promise<NewEvent[]> {
  return writeEachTask(
    tx,
    inArray(
      task.id,
      tx
        .select({ id: taskLabel.taskId })
        .from(taskLabel)
        .where(inArray(taskLabel.labelId, [...from])),
    ),
    (before) => ({
      labelIds: [
        ...before.labelIds.filter((id) => !from.includes(id)),
        ...(to === null || before.labelIds.includes(to) ? [] : [to]),
      ],
    }),
    by,
  );
}

function movesInGraph(patch: UpdateTask): boolean {
  return patch.statusId !== undefined || patch.parentId !== undefined;
}

export async function createTask(
  tx: Transaction,
  authenticated: Caller,
  { projectId, blocks, blockedBy, pullRequests, ...request }: CreateTask,
): Promise<Refusable<TaskWrite, TaskWriteRefusal>> {
  const by = authenticated.actor;
  const { actorIds, mentions, people } = await writtenPeople(tx, request);
  const caller = await holdCallerRole(tx, authenticated, people);
  const edits = { blocks, blockedBy };
  const names = Object.values(edits).some((refs) => refs?.length);
  if (
    request.outcomeId ||
    movesInGraph(request) ||
    names ||
    pullRequests?.length
  ) {
    await lockTaskGraph(tx);
  }
  const dependencies = await locateDependencyEdits(tx, caller, edits);
  if (!dependencies) return { refusal: { problem: "not-found" } };
  const { located, counterparts } = dependencies;
  const patch = await withParent(tx, caller, request);
  if (!patch) return { refusal: { problem: "not-found" } };
  const related = await teamsOfTasks(tx, [patch.parentId, ...counterparts]);
  const held = await holdEachTeam(tx, caller, [projectId, ...related], {
    actorIds,
    memberships: membershipsOf(projectId, actorIds),
  });
  if (!held) return { refusal: { problem: "not-found" } };
  const members = held.membersOf(projectId);
  const labels = await labelPlacements(tx, patch.labelIds, "lock");
  const linkedOutcome = await lockOutcomeAtDestination(
    tx,
    projectId,
    patch.outcomeId,
    "link",
  );
  const place = await allocatePlace(tx, projectId);
  const pullRequestIds = await lockPullRequests(tx, pullRequests);
  if (counterparts.length > 0) await lockTaskRows(tx, counterparts, "update");
  const ids = await newRowIds(tx);
  const seed = { ...place, id: ids.task, creatorId: by.id };
  const written = await applyAndSave(
    tx,
    { kind: "create", seed },
    patch,
    by,
    members,
    await loadContext(tx, projectId, null, patch, labels, ids, linkedOutcome),
    {
      ...mentions(),
      visitors: held.visitorsOf(projectId),
      links: pullRequests && { stored: [], edits: { pullRequests } },
    },
  );
  if ("refusal" in written) return written;
  await saveLinks(tx, written.result, by, pullRequestIds);
  return withDependencyEdits(tx, caller, ids.task, located, written);
}

type UpdateRefusal =
  | TaskWriteRefusal
  | { problem: "invalid-duplicate" }
  | { problem: "task-archived" }
  | { problem: "validation"; errors: ValidationIssue[] }
  | { problem: "precondition-failed"; version: number };

async function editDuplicate(
  tx: Transaction,
  authenticated: Caller,
  ref: TaskRef,
  original: TaskRef | null,
  expected: number | null,
): Promise<Refusable<TaskWrite, UpdateRefusal>> {
  const caller = await holdCallerRole(tx, authenticated);
  await lockTaskGraph(tx);
  const source = await locateTask(tx, caller, ref);
  const target = original ? await locateTask(tx, caller, original) : null;
  const missing = { refusal: { problem: "not-found" } } as const;
  if (!source || (original && !target)) return missing;
  const { id, projectId } = source;
  const [link] = await tx
    .select({
      targetId: taskDuplicate.targetId,
      previous: taskDuplicate.previousStatusId,
      team: task.projectId,
    })
    .from(taskDuplicate)
    .innerJoin(task, eq(task.id, taskDuplicate.targetId))
    .where(eq(taskDuplicate.sourceId, id));
  const teams = [projectId];
  if (target) teams.push(target.projectId);
  if (link) teams.push(link.team);
  const held = await holdTeams(tx, caller, teams);
  if (
    !held?.reached.has(projectId) ||
    (target && !held.reached.has(target.projectId))
  )
    return missing;
  const current = link && held.reached.has(link.team) ? link : null;
  await lockTaskRows(tx, target && !current ? [id, target.id] : [id], "update");
  const before = await loadTask(tx, id);
  const { version, archivedAt, canceledAt, statusId } = before.task;
  if (expected !== null && expected !== version)
    return { refusal: { problem: "precondition-failed", version } };
  const invalid = { refusal: { problem: "invalid-duplicate" } } as const;
  if (archivedAt) return invalid;
  const unchanged: TaskWrite = {
    task: before.task,
    standing: before.standing,
    change: null,
    handoff: null,
    events: [],
  };
  if (current?.targetId === target?.id)
    return { result: unchanged, events: [] };
  let restore: StatusId | null = null;
  if (target) {
    if (current || target.id === id) return invalid;
    const other = await loadTask(tx, target.id);
    if (other.task.archivedAt || other.task.canceledAt) return invalid;
    const values = {
      sourceId: id,
      targetId: target.id,
      previousStatusId: canceledAt ? null : statusId,
    };
    await tx
      .insert(taskDuplicate)
      .values(values)
      .onConflictDoUpdate({ target: taskDuplicate.sourceId, set: values });
  } else if (current) {
    restore = current.previous;
    await tx.delete(taskDuplicate).where(eq(taskDuplicate.sourceId, id));
  }
  if (restore || !canceledAt) {
    const statuses = await statusesOf(tx, projectId);
    const next =
      statuses.find((s) => s.id === restore) ??
      statuses.find((s) => s.type === (restore ? "unstarted" : "canceled"));
    if (!next) return invalid;
    return writeTask(
      tx,
      before,
      { statusId: StatusId.parse(next.id) },
      caller.actor,
      held.membersOf(projectId),
      new Map(),
      { handoffMentions: [], newDescriptionMentions: [] },
    );
  }
  return { result: unchanged, events: [] };
}

export function updateTask(
  tx: Transaction,
  authenticated: Caller,
  ref: TaskRef,
  request: UpdateTask,
  expectedVersion: number | null,
) {
  if (request.duplicateOf !== undefined)
    return editDuplicate(
      tx,
      authenticated,
      ref,
      request.duplicateOf,
      expectedVersion,
    );
  return retryTaskMove(tx, (attempt) =>
    attemptUpdate(attempt, authenticated, ref, request, expectedVersion),
  );
}

function countSuspendedActor(tx: Transaction, id: ActorId) {
  const suspended = and(eq(actor.id, id), isNotNull(actor.deactivatedAt));
  return tx.$count(actor, suspended);
}

function orderedPair(a: TaskId, b: TaskId): [TaskId, TaskId] {
  return a < b ? [a, b] : [b, a];
}

async function locateRelatedRefs(
  tx: Transaction,
  reader: Reader,
  refs: readonly TaskRef[] | undefined,
): Promise<TaskId[] | null> {
  if (!refs?.length) return [];
  const ids: TaskId[] = [];
  for (const ref of new Set(refs)) {
    const found = await locateTask(tx, reader, ref);
    if (!found) return null;
    ids.push(found.id);
  }
  return ids;
}

async function saveRelatedEdits(
  tx: Transaction,
  taskId: TaskId,
  actorId: ActorId,
  removeIds: readonly TaskId[],
  addIds: readonly TaskId[],
): Promise<void> {
  const removePairs = removeIds
    .filter((id) => id !== taskId)
    .map((id) => orderedPair(taskId, id));
  if (removePairs.length > 0) {
    await tx.delete(taskRelation).where(
      inArray(
        sql`(${taskRelation.taskA}, ${taskRelation.taskB})`,
        removePairs.map(([a, b]) => sql`(${a}::uuid, ${b}::uuid)`),
      ),
    );
  }
  if (addIds.length > 0) {
    await tx
      .insert(taskRelation)
      .values(
        addIds.map((id) => {
          const [taskA, taskB] = orderedPair(taskId, id);
          return { taskA, taskB, createdById: actorId };
        }),
      )
      .onConflictDoNothing();
  }
}

async function attemptUpdate(
  tx: Transaction,
  authenticated: Caller,
  ref: TaskRef,
  request: UpdateTask,
  expectedVersion: number | null,
): Promise<Refusable<TaskWrite, UpdateRefusal>> {
  const by = authenticated.actor;
  const located = await locateTask(tx, authenticated, ref);
  if (!located) return { refusal: { problem: "not-found" } };
  const {
    projectId: destinationId,
    removeBlocks,
    removeBlockedBy,
    blocks,
    blockedBy,
    related: relatedRefs,
    removeRelated: removeRelatedRefs,
    pullRequests,
    removePullRequests,
    ...fields
  } = request;
  const moves =
    destinationId !== undefined && destinationId !== located.projectId;
  const target = destinationId ?? located.projectId;
  const { actorIds, mentions, people } = await writtenPeople(tx, fields);
  const assignee = fields.delegateId === null ? located.assigneeId : undefined;
  if (assignee) people.push(assignee);
  const caller = await holdCallerRole(tx, authenticated, people);
  const edits = { removeBlocks, removeBlockedBy, blocks, blockedBy };
  const hasRelated = Boolean(relatedRefs?.length || removeRelatedRefs?.length);
  if (
    moves ||
    fields.outcomeId !== undefined ||
    movesInGraph(fields) ||
    pullRequests ||
    removePullRequests ||
    hasRelated ||
    Object.values(edits).some((refs) => refs?.length)
  ) {
    await lockTaskGraph(tx);
  }
  const dependencies = await locateDependencyEdits(tx, caller, edits);
  if (!dependencies) return { refusal: { problem: "not-found" } };
  const { located: dependencyIds, counterparts } = dependencies;
  const relatedIds = await locateRelatedRefs(tx, caller, relatedRefs);
  const removeRelatedIds = await locateRelatedRefs(
    tx,
    caller,
    removeRelatedRefs,
  );
  if (!relatedIds || !removeRelatedIds)
    return { refusal: { problem: "not-found" } };
  if (relatedIds.includes(located.id)) {
    return {
      refusal: {
        problem: "validation",
        errors: [
          {
            in: "body",
            pointer: "/related",
            detail: "A task cannot be related to itself.",
          },
        ],
      },
    };
  }
  const patch = await withParent(tx, caller, fields);
  if (!patch) return { refusal: { problem: "not-found" } };
  const relatedCounterparts = [...relatedIds, ...removeRelatedIds];
  const related = await teamsOfTasks(tx, [
    patch.parentId,
    ...counterparts,
    ...relatedCounterparts,
  ]);
  const teams = [located.projectId, target, ...related];
  const held = await holdEachTeam(tx, caller, teams, {
    actorIds,
    memberships: membershipsOf(target, moves ? undefined : actorIds),
  });
  if (!held) {
    await confirmTaskTeam(tx, caller, located);
    return { refusal: { problem: "not-found" } };
  }
  const members = held.membersOf(target);
  const labels = await labelPlacements(tx, patch.labelIds, "lock");
  const subTasks = moves
    ? await subTasksMovingWith(tx, located.id, located.projectId)
    : [];
  const carried = new Map<OutcomeId, TaskContext["outcome"]>();
  if (moves) {
    const links = await tx
      .selectDistinct({ id: task.outcomeId })
      .from(task)
      .where(inArray(task.id, [located.id, ...subTasks]));
    for (const { id } of links) {
      if (id)
        carried.set(
          id,
          await lockOutcomeAtDestination(tx, target, id, "carry"),
        );
    }
  }
  const requestedOutcome = await lockOutcomeAtDestination(
    tx,
    target,
    patch.outcomeId,
    "link",
  );
  const place = moves ? await allocatePlace(tx, target) : undefined;
  const pullRequestIds = await lockPullRequests(tx, pullRequests);
  await lockTaskRows(
    tx,
    [located.id, ...subTasks, ...counterparts, ...relatedCounterparts],
    "update",
  );
  if (!(await confirmTaskTeam(tx, caller, located)))
    return { refusal: { problem: "not-found" } };
  const before = await loadTask(tx, located.id, moves ? target : undefined);
  const { version } = before.task;
  if (expectedVersion !== null && expectedVersion !== version) {
    return { refusal: { problem: "precondition-failed", version } };
  }
  if (relatedIds.length > 0) {
    if (before.task.archivedAt !== null) {
      return { refusal: { problem: "task-archived" } };
    }
    const archived = await tx
      .select({ id: task.id })
      .from(task)
      .where(and(inArray(task.id, relatedIds), isNotNull(task.archivedAt)))
      .limit(1);
    if (archived.length > 0) return { refusal: { problem: "task-archived" } };
  }
  if (assignee !== undefined && before.task.assigneeId !== assignee)
    throw new TaskMoved();
  const clearsSuspendedAssignee =
    assignee != null &&
    before.task.delegateId !== null &&
    (patch.assigneeId === undefined ||
      (!moves && patch.assigneeId === assignee)) &&
    (await countSuspendedActor(tx, assignee)) > 0;
  const linkedOutcome =
    patch.outcomeId === undefined && before.task.outcomeId
      ? carried.get(before.task.outcomeId)
      : requestedOutcome;
  const stored =
    (pullRequests ?? removePullRequests) && (await linksOf(tx, located.id));
  for (const { url, id } of stored ?? []) pullRequestIds.set(url, id);
  const written = await writeTask(
    tx,
    before,
    clearsSuspendedAssignee ? { ...patch, assigneeId: null } : patch,
    by,
    members,
    labels,
    mentions(before.task.description),
    place,
    linkedOutcome,
    {
      visitors: held.visitorsOf(target),
      links: stored && { stored, edits: { pullRequests, removePullRequests } },
    },
  );
  if ("refusal" in written) return written;
  if (
    by.kind === "human" &&
    patch.handoffNote === undefined &&
    before.task.holderId &&
    before.task.holderId !== by.id &&
    written.result.change?.changes.delegateId &&
    written.result.task.holderId === by.id
  )
    await readUndoneHandoffs(
      tx,
      sql`SELECT id, ${by.id}::uuid, version, assignee_id::text FROM ${task} WHERE id = ${located.id}`,
      sql`${notification.userId} = ${before.task.holderId} AND ${notification.taskId} = ${located.id}`,
    );
  await saveLinks(tx, written.result, by, pullRequestIds);
  if (hasRelated) {
    await saveRelatedEdits(tx, located.id, by.id, removeRelatedIds, relatedIds);
  }
  const subTaskEvents = await moveSubTasks(
    tx,
    subTasks,
    by,
    members,
    target,
    carried,
  );
  return withDependencyEdits(
    tx,
    caller,
    located.id,
    dependencyIds,
    written,
    subTaskEvents,
    moves ? [located.id, ...subTasks] : [],
  );
}

export async function tasksNamed(
  db: Queryable,
  { repositoryId, number }: PullRequestAt,
  names: TaskNames,
): Promise<[TaskId, NamedKind][]> {
  if (names.size === 0) return [];
  const first = [...names].slice(0, namesReadAtMost);
  const wanted = first.map(([name]) => name.split("-"));
  const found = await db
    .select({
      id: task.id,
      name: sql<string>`${projectKey.key} || '-' || ${taskAlias.number}`,
    })
    .from(taskAlias)
    .innerJoin(projectKey, eq(projectKey.projectId, taskAlias.projectId))
    .innerJoin(task, eq(task.id, taskAlias.taskId))
    .where(
      and(
        activeTeam(task.projectId),
        isNull(task.archivedAt),
        inArray(
          sql`(${projectKey.key}, ${taskAlias.number})`,
          wanted.map(([key, at]) => sql`(${key}, ${Number(at)})`),
        ),
      ),
    );
  const tasks = new Map(found.map((row) => [row.name, row.id]));
  const links = await db
    .select({ id: taskPullRequest.taskId, kind: taskPullRequest.kind })
    .from(taskPullRequest)
    .innerJoin(task, eq(task.id, taskPullRequest.taskId))
    .innerJoin(pullRequest, eq(pullRequest.id, taskPullRequest.pullRequestId))
    .where(
      and(
        activeTeam(task.projectId),
        eq(pullRequest.githubRepositoryId, repositoryId),
        eq(pullRequest.number, number),
      ),
    );
  const linked = new Set(links.map(({ id }) => id));
  const kinds = new Map<TaskId, NamedKind>();
  for (const [name, kind] of first) {
    const id = tasks.get(name);
    if (id) keepStrongest(kinds, id, kind);
  }
  const all = [...kinds];
  const kept = links.filter(
    ({ id, kind }) => kind !== null && kinds.get(id) !== "skip",
  );
  return [
    ...all.filter(([id, kind]) => kind === "skip" && linked.has(id)),
    ...all
      .filter(([id, kind]) => kind !== "skip" && !linked.has(id))
      .slice(0, Math.max(0, automaticLinksAtMost - kept.length)),
  ];
}

async function systemWriter(tx: Transaction): Promise<Writer> {
  const { id, kind } = await systemActor(tx);
  return { id: ActorId.parse(id), kind };
}

export async function followStages(
  tx: Transaction,
  linked: readonly { id: TaskId }[],
): Promise<NewEvent[]> {
  const ids = linked.map(({ id }) => id);
  const locked = await tx
    .select({ id: task.id, last: task.pullRequestStage })
    .from(task)
    .where(inArray(task.id, ids))
    .orderBy(asc(task.id))
    .for("update");
  const events: NewEvent[] = [];
  for (const { id, last } of locked) {
    const link = await stageOf(tx, id);
    if (!link) {
      if (last) await saveStage(tx, id, null);
      continue;
    }
    if (link === "waits" || link.stage === last) continue;
    const { url, stage, allIntoDefault } = link;
    const before = await loadTask(tx, id);
    const { projectId } = before.task;
    const { pullRequestStatuses: chosen, mergedDefaultOnly } =
      await pullRequestRulesOf(tx, projectId);
    if (stage === "merged" && mergedDefaultOnly && !allIntoDefault) continue;
    await saveStage(tx, id, stage);
    const statuses = await statusesOf(tx, projectId);
    const statusId = statusForStage(before.task, last, stage, chosen, statuses);
    if (!statusId) continue;
    const by = await systemWriter(tx);
    const extra = { movedBy: { from: url, to: url, stage } };
    events.push(
      ...(await writeTaskOrThrow(
        tx,
        before,
        { statusId },
        by,
        new Set(),
        extra,
      )),
    );
  }
  return events;
}

export async function followName(
  tx: Transaction,
  at: PullRequestAt,
  taskId: TaskId,
  kind: NamedKind,
): Promise<NewEvent[]> {
  await lockTaskGraph(tx);
  const team = tx
    .select({ id: task.projectId })
    .from(task)
    .where(eq(task.id, taskId));
  if (!(await lockTeams(tx, inArray(project.id, team))).size) return [];
  const url = await addressToLink(tx, at);
  if (!url) return [];
  const skipped = kind === "skip";
  const ids = await lockPullRequests(tx, skipped ? [] : [{ url }]);
  const before = await lockTask(tx, taskId);
  const stored = await linksOf(tx, taskId);
  const same = stored.filter(
    (link) =>
      link.repositoryId === at.repositoryId &&
      addressOf(link.url).number === at.number,
  );
  const removePullRequests = same.flatMap((link) =>
    link.kind === null ? [] : [link.url],
  );
  const settled = skipped
    ? removePullRequests.length === 0
    : same.length > 0 || (await wasRemoved(tx, taskId, at));
  if (before.task.archivedAt || settled) return [];
  for (const link of stored) ids.set(link.url, link.id);
  const by = await systemWriter(tx);
  const written = await writeTask(
    tx,
    before,
    {},
    by,
    new Set(),
    new Map(),
    { handoffMentions: [], newDescriptionMentions: [] },
    undefined,
    null,
    {
      links: skipped
        ? { stored, edits: { removePullRequests } }
        : { stored, edits: { pullRequests: [{ url }] }, kind },
    },
  );
  if ("refusal" in written) return [];
  await saveLinks(tx, written.result, by, ids);
  return written.events;
}

export async function setTaskArchived(
  tx: Transaction,
  authenticated: Reader,
  ref: TaskRef,
  archived: boolean,
): Promise<Refusable<Task, { problem: "not-found" }>> {
  const set = await setTaskArchiveState(tx, authenticated, ref, archived, null);
  if ("refusal" in set) return { refusal: { problem: "not-found" } };
  return { result: set.result.task, events: set.events };
}

export async function setTaskArchiveState(
  tx: Transaction,
  authenticated: Reader,
  ref: TaskRef,
  archived: boolean,
  expectedVersion: number | null,
): Promise<
  Refusable<
    TaskArchiveState,
    | { problem: "not-found" }
    | { problem: "precondition-failed"; version: number }
  >
> {
  const by = authenticated.actor;
  const caller = await holdCallerRole(tx, authenticated);
  await lockTaskGraph(tx);
  const located = await locateTask(tx, caller, ref);
  if (!located) return { refusal: { problem: "not-found" } };
  const held = await holdEachTeam(tx, caller, [located.projectId]);
  if (!held) return { refusal: { problem: "not-found" } };
  await lockTaskRows(tx, [located.id], "update");
  const before = await loadTask(tx, located.id);
  const { version } = before.task;
  if (expectedVersion !== null && expectedVersion !== version)
    return { refusal: { problem: "precondition-failed", version } };
  const { at, change: changeId } = await newRowIds(tx);
  const {
    task: after,
    change,
    events,
  } = archiveTask(before.task, archived, by, { at, changeId });
  if (change) {
    await tx
      .update(task)
      .set({
        archivedAt: dateOrNull(after.archivedAt),
        version: after.version,
        updatedAt: new Date(after.updatedAt),
      })
      .where(eq(task.id, after.id));
    await insertTaskChanges(tx, [change]);
  }
  const shown = withTimes(after, before.standing);
  return { result: { task: shown, changed: change !== null }, events };
}

export function delegatesNotJoined(tx: Transaction, team: SQL) {
  return tx
    .selectDistinct({ id: actor.id, handle: actor.handle })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(actor, eq(actor.id, task.delegateId))
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.projectId, task.projectId),
        eq(projectMember.actorId, task.delegateId),
      ),
    )
    .where(and(team, isNull(projectMember.actorId)));
}

export async function returnDelegatedTasks(
  tx: Transaction,
  departed: readonly { id: string; handle: string }[],
  departure: Departure,
  projectId: ProjectId | null,
): Promise<NewEvent[]> {
  const handles = new Map(
    departed.map(({ id, handle }) => [ActorId.parse(id), handle]),
  );
  const ids = [...handles.keys()];
  return writeEachTask(
    tx,
    and(
      inArray(task.delegateId, ids),
      projectId === null ? undefined : eq(task.projectId, projectId),
    ) as SQL,
    async ({ delegateId, assigneeId }) => {
      const handle = delegateId && handles.get(delegateId);
      if (!handle) throw new Error("Expected a departed delegate");
      return assigneeId && (await countSuspendedActor(tx, assigneeId))
        ? {
            delegateId: null,
            assigneeId: null,
            handoffNote: `@${handle} can no longer hold the task. Its assignee is suspended, so it is unassigned.`,
          }
        : departurePatch(departure, handle);
    },
    await systemWriter(tx),
    departure === "deactivated"
      ? and(inArray(task.assigneeId, ids), isNotNull(task.delegateId))
      : undefined,
  );
}

function myActivity(db: Queryable, viewer: ActorId) {
  const action = (taskId: AnyColumn, at: AnyColumn) => ({
    taskId: sql<TaskId>`${taskId}`.as("task_id"),
    at: sql<Date>`${at}`.as("at"),
  });
  const actions = db
    .select(action(task.id, task.createdAt))
    .from(task)
    .where(eq(task.creatorId, viewer))
    .unionAll(
      db
        .select(action(taskChange.taskId, taskChange.createdAt))
        .from(taskChange)
        .where(eq(taskChange.actorId, viewer)),
    )
    .unionAll(
      db
        .select(action(comment.taskId, comment.createdAt))
        .from(comment)
        .where(and(eq(comment.authorId, viewer), isNull(comment.deletedAt))),
    )
    .unionAll(
      db
        .select(action(taskChange.taskId, taskChange.createdAt))
        .from(taskChange)
        .innerJoin(task, eq(task.id, taskChange.taskId))
        .where(
          and(
            sql`${taskChange.changes} -> 'statusId' ->> 'from' IS NOT NULL`,
            or(eq(task.assigneeId, viewer), eq(task.delegateId, viewer)),
          ),
        ),
    )
    .as("action");
  return db
    .select({
      taskId: actions.taskId,
      at: sql<Date>`max(${actions.at})`
        .mapWith(taskChange.createdAt)
        .as("my_activity_at"),
    })
    .from(actions)
    .groupBy(actions.taskId)
    .as("my_activity");
}

type MyActivity = ReturnType<typeof myActivity>;

type HandoffLine = { at: string; actorId: ActorId; body: string | null };
type MatchedComment = { id: CommentId; body: string };

type ListedRow = ReadTaskRow & {
  duplicateOf?: TaskIdentifier | null;
  myActivityAt: Date | null;
  parentIdentifier?: string | null;
  holderActivity?: { at: string | null } | null;
  lastHandoff?: HandoffLine | null;
  matchedComment?: MatchedComment | null;
  statusName?: string;
};

type SortKey = {
  expression: SQL;
  cursorKey: z.ZodType<string | number>;
  instant?: true;
  param: (key: string | number) => SQL;
};

function instantKey(expression: SQL): SortKey {
  return {
    expression,
    instant: true,
    cursorKey: z.iso.datetime(),
    param: (key) => sql`${key}::timestamptz`,
  };
}

const holderSinceKey = sql`coalesce(${task.holderSince}, ${task.statusSince})`;

const cursorInstant = (key: SQLWrapper) =>
  sql<string>`coalesce(to_char(${key} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), ${key}::text)`;

const statusHolderSinceKey = sql`((case ${status.type} when 'started' then '0' when 'unstarted' then '1' else '2' end) || ${cursorInstant(holderSinceKey)}) collate "C"`;

type SortName = Exclude<TaskSort, `-${string}`>;

function sortKeyOf(
  name: SortName,
  descending: boolean,
  activity: MyActivity | null,
  held: boolean,
): SortKey | null {
  switch (name) {
    case "updatedAt":
      return instantKey(sql`${task.updatedAt}`);
    case "createdAt":
      return instantKey(sql`${task.createdAt}`);
    case "priority":
      return {
        expression: sql`(CASE WHEN ${task.priority} = 0 THEN 5 ELSE ${task.priority} END)`,
        cursorKey: z.int(),
        param: (key) => sql`${key}::integer`,
      };
    case "manual":
      return {
        expression: manualKey,
        cursorKey: z.string().regex(/^\d{1,28}$/),
        param: (key) => sql`${key}::numeric`,
      };
    case "priorityDueOn":
      return {
        expression: sql`((CASE WHEN ${task.priority} = 0 THEN '5' ELSE ${task.priority}::text END) || CASE WHEN ${task.dueOn} IS NULL THEN '1' ELSE '0' || to_char(${task.dueOn}::timestamp, 'YYYY-MM-DD') END) COLLATE "C"`,
        cursorKey: z.string().regex(/^[1-5](?:1|0\d{4}-\d{2}-\d{2})$/),
        param: (key) => sql`${key}::text COLLATE "C"`,
      };
    case "myActivityAt":
      return activity && instantKey(sql`${activity.at}`);
    case "statusSince":
      return instantKey(sql`${task.statusSince}`);
    case "holderSince":
      return held ? instantKey(holderSinceKey) : null;
    case "statusHolderSince":
      return held
        ? {
            expression: statusHolderSinceKey,
            cursorKey: z
              .string()
              .regex(/^[0-2]\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
            param: (key) => sql`${key}::text collate "C"`,
          }
        : null;
    case "finishedAt": {
      const none = descending ? "-infinity" : "infinity";
      const expression = sql`coalesce(${task.completedAt}, ${task.canceledAt}, ${sql.raw(`'${none}'::timestamptz`)})`;
      return {
        ...instantKey(expression),
        cursorKey: z.union([z.iso.datetime(), z.literal(none)]),
      };
    }
  }
}

function sortOf(sort: TaskSort, activity: MyActivity | null, held: boolean) {
  const descending = sort.startsWith("-");
  const name = (descending ? sort.slice(1) : sort) as SortName;
  const key = sortKeyOf(name, descending, activity, held);
  return key && { descending, key };
}

const TaskCursor = z.object({
  joined: z.literal(true).optional(),
  teamId: ProjectId.optional(),
  sort: z.string(),
  key: z.union([z.string(), z.number()]),
  id: TaskId,
  rank: z.int().min(0).max(2).optional(),
  view: TaskListPage.shape.view
    .unwrap()
    .extend({ day: z.string().optional() })
    .or(z.string())
    .optional(),
});

type CursorStart =
  | { valid: true; after: z.infer<typeof TaskCursor> | null }
  | { valid: false; errors: ValidationIssue[] };

function decodeTaskCursor(
  { cursor, sort, q, comments, joined }: TaskListQuery,
  key: SortKey,
  view: z.infer<typeof TaskCursor>["view"],
  teamId?: ProjectId,
): CursorStart {
  if (cursor === undefined) return { valid: true, after: null };
  const invalid: CursorStart = {
    valid: false,
    errors: [
      {
        in: "query",
        pointer: "/cursor",
        detail:
          "Unknown cursor, or a cursor of another sort, view, version of the view or day.",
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
  if (parsed.data.teamId !== teamId) return invalid;
  if (parsed.data.joined !== (joined || undefined)) return invalid;
  if (!isDeepStrictEqual(parsed.data.view, view)) return invalid;
  if ((parsed.data.rank !== undefined) !== Boolean(comments && q !== undefined))
    return invalid;
  if (!key.cursorKey.safeParse(parsed.data.key).success) return invalid;
  return { valid: true, after: parsed.data };
}

function taskCursor(
  sort: TaskSort,
  { cursorValue: key, id }: { cursorValue: string | number; id: TaskId },
  view: z.infer<typeof TaskCursor>["view"],
  teamId?: ProjectId,
  rank?: number,
  joined?: true,
) {
  return Buffer.from(
    JSON.stringify({ sort, key, id, view, teamId, rank, joined }),
  ).toString("base64url");
}

const parentIdentifierOf = (caller: Caller) =>
  sql<
    string | null
  >`(select parent_team.key || '-' || parent.number from ${task} as parent join ${project} as parent_team on parent_team.id = parent.project_id where parent.id = ${task.parentId} and ${readsTeam(caller, sql`parent.project_id`)})`;

const blockedIs = (blocked: boolean | undefined) =>
  blocked === undefined ? undefined : sql`${isBlockedColumn} = ${blocked}`;

function toListedTask(row: ListedRow, q?: string): ListedTask {
  const { lastHandoff, matchedComment, statusName, statusType } = row;
  return {
    ...toReadTask(row),
    ...(row.duplicateOf !== undefined && { duplicateOf: row.duplicateOf }),
    ...(row.myActivityAt !== null && {
      myActivityAt: row.myActivityAt.toISOString(),
    }),
    ...(row.parentIdentifier !== undefined && {
      parentIdentifier: ListedTask.shape.parentIdentifier.parse(
        row.parentIdentifier,
      ),
    }),
    ...(row.holderActivity && {
      holderActedAt:
        row.holderActivity.at && new Date(row.holderActivity.at).toISOString(),
    }),
    ...(lastHandoff !== undefined && {
      statusName,
      statusType,
      lastHandoff: lastHandoff && {
        at: new Date(lastHandoff.at).toISOString(),
        actorId: lastHandoff.actorId,
        text:
          lastHandoff.body === null
            ? null
            : lineExcerpt(lastHandoff.body, { length: 120, firstLine: true }) ||
              null,
      },
    }),
    ...(matchedComment &&
      q !== undefined && {
        matchedComment: {
          id: matchedComment.id,
          excerpt:
            matchExcerpt(matchedComment.body, q) ??
            lineExcerpt(matchedComment.body, { length: 90, firstLine: true }),
        },
      }),
  };
}

const holderActivity = sql<{
  at: string | null;
}>`json_build_object('at', greatest(
    (select max(${taskChange.createdAt}) filter (where ${taskChange.actorId} = ${task.holderId} and ${taskChange.createdAt} >= ${task.holderSince})
      from ${taskChange} where ${taskChange.taskId} = ${task.id}),
    (select max(greatest(${comment.createdAt}, ${comment.editedAt})) filter (where ${comment.authorId} = ${task.holderId} and greatest(${comment.createdAt}, ${comment.editedAt}) >= ${task.holderSince})
      from ${comment} where ${comment.taskId} = ${task.id})
  ))`;

const holderActivityColumn = sql<{ at: string | null } | null>`(
  select ${holderActivity} from ${actor}
  where ${actor.id} = ${task.holderId} and ${actor.kind} = 'agent' and ${openTasks}
)`;

async function locateNamedTasks<Name extends string>(
  db: Queryable,
  reader: Reader,
  refs: Record<Name, TaskRef | undefined>,
): Promise<Record<Name, TaskId | undefined> | null> {
  const located: [Name, TaskId | undefined][] = [];
  for (const [name, ref] of Object.entries(refs) as [
    Name,
    TaskRef | undefined,
  ][]) {
    if (ref === undefined) {
      located.push([name, undefined]);
      continue;
    }
    const found = await locateTask(db, reader, ref);
    if (!found) return null;
    located.push([name, found.id]);
  }
  return Object.fromEntries(located) as Record<Name, TaskId | undefined>;
}

function linksTo(url: string): SQL {
  const { owner, name, number } = addressOf(url);
  return inArray(
    task.id,
    sql`(select ${taskPullRequest.taskId} from ${taskPullRequest} join ${pullRequest} on ${pullRequest.id} = ${taskPullRequest.pullRequestId} where ${pullRequest.owner} = ${owner} and ${pullRequest.name} = ${name} and ${pullRequest.number} = ${number})`,
  );
}

const singleHan = /^\p{Script=Han}$/u;
let hanVariants: Map<string, string[]> | undefined;

function hanPatternsFor(q: string): string[] | null {
  const normalized = q.trim().normalize("NFKC");
  if (!singleHan.test(normalized)) return null;
  if (!hanVariants) {
    hanVariants = new Map();
    const ranges: [number, number][] = [
      [0x2e80, 0x33ff],
      [0xf900, 0xfaff],
      [0x1f200, 0x1f2ff],
      [0x2f800, 0x2fa1f],
    ];
    for (const [lo, hi] of ranges) {
      for (let cp = lo; cp <= hi; cp++) {
        const ch = String.fromCodePoint(cp);
        const nfkc = ch.normalize("NFKC");
        if (nfkc === ch) continue;
        for (const c of nfkc) {
          if (!singleHan.test(c)) continue;
          const list = hanVariants.get(c);
          if (list) list.push(ch);
          else hanVariants.set(c, [ch]);
        }
      }
    }
  }
  const forms = new Set([normalized, ...(hanVariants.get(normalized) ?? [])]);
  return [...forms].map((ch) => `%${ch}%`);
}

function textSearch(
  q: string,
  body: SQL,
  target: "task" | "title" | "comment" | "indexed",
) {
  const discussion = target === "comment" || target === "indexed";
  if (discussion) {
    const hanPatterns = hanPatternsFor(q);
    if (hanPatterns) {
      return sql`${body} like any (${sql.param(hanPatterns)}::text[])`;
    }
  }
  const terms = q.split(/\s+/);
  const wholeWords = terms.length > 8 || /"|(^|[\s!&|()<])-|\sor[\s(]/i.test(q);
  const tsq = sql`websearch_to_tsquery('simple', ${q})`;
  const words = sql`to_tsvector('simple', ${body}) @@ ${tsq}`;
  if (target === "task" && wholeWords) {
    const matches = (query: SQL) =>
      inArray(
        task.id,
        sql`(select id from ${task} where to_tsvector('simple', ${body}) @@ ${query})`,
      );
    if (!q.startsWith("-")) return matches(tsq);
    const plain = sql`plainto_tsquery('simple', ${q})`;
    return sql`case when ${tsq} = !! ${plain} and numnode(${plain}) > 0 then not ${matches(plain)} else ${matches(tsq)} end`;
  }
  const required =
    q.includes("-") && /or/i.test(q)
      ? sql`replace((${tsq})::text, ' | ', ' & ')::tsquery`
      : tsq;
  const wordMatch = and(
    wholeWords
      ? undefined
      : sql`${terms.join("")} ~* '[^[:alnum:]]|[0-9]e[0-9]'`,
    discussion ? sql`strpos(querytree(${required}), '''') > 0` : undefined,
    words,
  );
  if (wholeWords) return wordMatch;
  const contains = (input: SQL) => {
    const patterns = sql`string_to_array('%' || replace(replace(replace(replace(${input}, '\\', '\\\\'), '%', '\\%'), '_', '\\_'), ' ', '% %') || '%', ' ')`;
    const grams = sql`resolay_cut_grams(${input} collate "default")`;
    return and(
      discussion ? sql`${input} ~ '[^[:space:]]{2}'` : undefined,
      target === "indexed"
        ? sql`resolay_search_grams(${body}) @> ${grams}`
        : undefined,
      target === "task"
        ? sql`${task.searchText} like all (${patterns})`
        : sql`(lower((${body}) collate pg_c_utf8) like all (${patterns}) or (octet_length(${body}) <> char_length(${body}) and (lower((${body}) collate pg_c_utf8) || chr(10) || lower(normalize(${body}, NFKC) collate pg_c_utf8)) like all (${patterns})))`,
    );
  };
  return or(
    contains(sql`lower((${terms.join(" ")}) collate pg_c_utf8)`),
    q.normalize("NFKC") === q
      ? undefined
      : and(
          sql`normalize(${q}, NFKC) <> ${q}`,
          contains(
            sql`regexp_replace(btrim(lower(normalize(${q}, NFKC) collate pg_c_utf8)), '\\s+', ' ', 'g')`,
          ),
        ),
    wordMatch,
  );
}

function searchCondition(q: string, titleOnly = false) {
  const identifier = TaskIdentifier.safeParse(q.normalize("NFKC"));
  return or(
    titleOnly
      ? textSearch(q, sql`${task.title}`, "title")
      : textSearch(q, sql`${task.title} || ' ' || ${task.description}`, "task"),
    identifier.success ? refCondition(identifier.data) : undefined,
    PullRequestUrl.safeParse(q).success ? linksTo(q) : undefined,
  );
}

export function commentBodyCondition(q: string, indexed = false) {
  return and(
    sql`searched.deleted_at is null and searched.type <> 'agent_progress'`,
    textSearch(q, sql`searched.body`, indexed ? "indexed" : "comment"),
  );
}

function descendantsOf(ancestorId: TaskId): SQL {
  return sql`(WITH RECURSIVE subtree(id) AS (SELECT id FROM ${task} WHERE parent_id = ${ancestorId} UNION SELECT below.id FROM ${task} AS below JOIN subtree ON below.parent_id = subtree.id) SELECT id FROM subtree)`;
}

const startingTypes: Record<TeamViewType, readonly StatusType[]> = {
  allTasks: StatusType.options,
  activeTasks: ["unstarted", "started"],
  backlog: ["triage", "backlog"],
};

function meets(
  db: Queryable,
  condition: WorkspaceViewFilter[number],
  me: ActorId,
  teamId: ProjectId | undefined,
  today: string,
  timeZone: string,
): SQL {
  if (!condition.values.length) return sql`false`;
  switch (condition.field) {
    case "team":
      return inArray(task.projectId, condition.values);
    case "statusType":
      return inArray(status.type, condition.values);
    case "text":
      return searchCondition(condition.values[0] ?? "") ?? sql`false`;
    case "status":
      return inArray(task.statusId, condition.values);
    case "assignee":
    case "holder":
      return inArray(
        sql`coalesce(${condition.field === "holder" ? task.holderId : task.assigneeId}::text, 'none')`,
        condition.values.map((value) => (value === "me" ? me : value)),
      );
    case "priority":
      return inArray(task.priority, condition.values.map(Number));
    case "project": {
      const matches = inArray(
        sql`coalesce(${task.outcomeId}::text, 'none')`,
        condition.values,
      );
      if (!teamId) return matches;
      const ids = [
        ...new Set(
          [...condition.values].filter(
            (value): value is OutcomeId => value !== "none",
          ),
        ),
      ];
      const known = db
        .select({ count: sql`count(*)` })
        .from(outcomeTeam)
        .where(
          and(
            eq(outcomeTeam.teamId, teamId),
            inArray(outcomeTeam.outcomeId, ids),
          ),
        );
      return sql`case when (${known}) = ${ids.length} then ${matches} end`;
    }
    case "label": {
      const ids = condition.values.flatMap((value) =>
        value === "none" ? [] : [value],
      );
      const labelled = db.select({ id: taskLabel.taskId }).from(taskLabel);
      return or(
        inArray(task.id, labelled.where(inArray(taskLabel.labelId, ids))),
        ids.length < condition.values.length
          ? notExists(
              db
                .select({ found: sql`1` })
                .from(taskLabel)
                .where(eq(taskLabel.taskId, task.id)),
            )
          : undefined,
      ) as SQL;
    }
    case "due": {
      const day = sql`${today}::date`;
      return inArray(
        sql`case when ${task.dueOn} is null then 'none' when ${inArray(status.type, resolvedTypes)} or ${task.dueOn} > ${day} + 7 then 'later' when ${task.dueOn} < ${day} then 'overdue' else 'soon' end`,
        condition.values,
      );
    }
    case "updated": {
      const [window] = condition.values;
      if (!window) return sql`false`;
      const day = sql`(${task.updatedAt} at time zone ${timeZone})::date`;
      const cutoff = sql`${today}::date - ${updatedDays[window]}::int`;
      return window === "last7"
        ? sql`${day} between ${cutoff} and ${today}::date`
        : sql`${day} < ${cutoff}`;
    }
    case "pullRequest":
      return inArray(
        sql`coalesce(${pullRequestStateColumn(db)}, case when ${taskColumns.pullRequestCount} = 0 then 'none' else 'unknown' end)`,
        condition.values,
      );
  }
}

function viewConditions(
  db: Queryable,
  caller: Caller,
  view: { timeZone: string; projectId?: ProjectId | null },
  filter: WorkspaceViewFilter,
  now: Date,
) {
  const { timeZone } = view;
  const today = now.toLocaleDateString("sv-SE", { timeZone });
  const conditions = filter.map((condition) => {
    const met = meets(
      db,
      condition,
      caller.actor.id,
      view.projectId ?? undefined,
      today,
      timeZone,
    );
    return condition.operator === "is" ? met : not(met);
  });
  const usesDay = filter.some(
    ({ field }) => field === "due" || field === "updated",
  );
  return { conditions, day: usesDay ? today : undefined };
}

async function readView(
  db: Queryable,
  caller: Caller,
  id: ViewId,
  now: Date,
  scope: "team" | "both" = "team",
) {
  const [view] = await readableView(db, caller, id, scope);
  if (!view) return { problem: "not-found" } as const;
  const filter = (view.projectId ? ViewFilter : WorkspaceViewFilter).safeParse(
    view.filter,
  );
  if (!filter.success) return { problem: "view-filter-unsupported" } as const;
  const match = viewConditions(db, caller, view, filter.data, now);
  const shown = { id: view.id, version: view.version };
  return {
    name: view.name,
    projectId: view.projectId,
    shown,
    paged: match.day ? { ...shown, day: match.day } : shown,
    matching: and(
      view.projectId ? eq(task.projectId, view.projectId) : undefined,
      inArray(status.type, startingTypes[view.viewType]),
      ...match.conditions,
    ),
  };
}

type ReportItem = Omit<
  TaskReport["rows"][number],
  | "holder"
  | "closer"
  | "openMs"
  | "totalOpenMs"
  | "agentMs"
  | "waitMs"
  | "outcome"
> &
  Pick<Task, "holderId" | "createdAt" | "statusId"> & {
    waitingSince: string | null;
  };

export async function inReport(
  tx: Transaction,
  reader: Caller,
  joined: boolean,
  start: Date,
  end: Date,
  includeQuiet: boolean,
  filter?: SQL,
  changed?: TaskId[],
) {
  const visible = readsTeam(reader, task.projectId, joined ? "joined" : "read");
  const iso = (column: SQL) =>
    sql`to_char(${column} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  const finish = sql`coalesce(task.completed_at, task.canceled_at)`;
  const scope = sql`from task join project on project.id=task.project_id join status on status.id=task.status_id
    where ${and(changed ? inArray(task.id, changed) : unarchivedTasks, visible, filter)}`;
  const quiet = sql`(${openTasks} and task.updated_at < ${start} and status.type <> 'started'
    and task.delegate_id is null and not (${isWaitingColumn} and exists(select 1 from actor where id = task.holder_id and kind = 'human')))`;
  const { rows } = await tx.execute<ReportItem>(sql`
    select json_build_object('id', task.id, 'identifier', project.key || '-' || task.number,
      'title', task.title, 'projectId', task.project_id) as task,
      json_build_object('id', status.id, 'name', status.name, 'type', status.type, 'color', status.color) as status,
      task.status_id as "statusId", task.holder_id as "holderId", ${iso(sql`task.holder_since`)} as "holderSince",
      ${iso(sql`task.updated_at`)} as "updatedAt", ${iso(sql`task.archived_at`)} as "archivedAt",
      ${iso(sql`task.created_at`)} as "createdAt",
      ${isBlockedColumn} as "isBlocked", ${isWaitingColumn} as "isWaiting",
      ${iso(waitingSinceColumn)} as "waitingSince", ${iso(finish)} as "finishedAt"
    ${scope} ${changed ? sql`` : sql`and (${openTasks} or (${finish} >= ${start} and ${finish} < ${end}))`}
    ${changed || includeQuiet ? sql`` : sql`and not ${quiet}`}
    order by coalesce(${finish}, task.updated_at) desc, task.id desc limit ${taskReportLimit + 1}`);
  if (changed || includeQuiet) return { rows, quietOpen: 0 };
  const totals = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n ${scope} and ${quiet}`);
  return { rows, quietOpen: totals.rows[0]?.n ?? 0 };
}

type PageOptions = TaskListQuery & {
  preview?: Pick<WorkspaceViewPreview, "filter" | "timeZone" | "statusType">;
};

export function listTasks(
  db: Database,
  caller: Caller,
  query: PageOptions,
  now: Date,
) {
  if (!query.preview && query.outcome === undefined && query.view === undefined)
    return taskPage(db, caller, query, now);
  return db.transaction(async (tx) => {
    const current = await callerInSnapshot(tx, caller);
    if (!current) return { problem: "not-found" } as const;
    return taskPage(tx, current, query, now);
  }, readSnapshot);
}

export async function listAgentTasks(
  db: Database,
  caller: Caller,
  query: AgentTasksQuery,
  now: Date,
) {
  return db.transaction(async (tx) => {
    const current = await callerInSnapshot(tx, caller);
    if (!current) return { problem: "not-found" } as const;
    const view = query.view && (await readView(tx, current, query.view, now));
    if (view?.problem) return { problem: view.problem };
    const page = sql`(select id, agent_id, sort_key from (
      select ${task.id}, ${task.holderId} as agent_id, ${statusHolderSinceKey} as sort_key,
        row_number() over (partition by ${task.holderId} order by ${statusHolderSinceKey}, ${task.id}) as rank
      from ${task} join ${actor} on ${actor.id} = ${task.holderId} and ${actor.kind} = 'agent'
      join ${status} on ${status.id} = ${task.statusId}
      where ${visibleTo(current)} and ${openTasks} and ${unarchivedTasks}
        and ${view?.matching ?? sql`true`} and ${blockedIs(query.blocked) ?? sql`true`}
        and ${query.after ? gt(task.holderId, query.after) : sql`true`}
    ) ranked where rank <= 51 order by agent_id, sort_key, id limit 2001) page`;
    const rows = await tasksQuery(
      tx,
      {
        agentId: sql<ActorId>`page.agent_id`,
        waitingSince: waitingSinceColumn,
        parentIdentifier: parentIdentifierOf(current),
        holderActivity,
        pullRequestState: pullRequestStateColumn(tx),
        cursorValue: sql<string>`page.sort_key`,
        myActivityAt: sql<null>`null`,
      },
      current,
    )
      .innerJoin(page, sql`page.id = ${task.id}`)
      .orderBy(sql`page.agent_id, page.sort_key, page.id`);
    const partial = rows[2000]?.agentId;
    const groups = Map.groupBy(rows, (row) => row.agentId);
    if (partial) groups.delete(partial);
    const data = Array.from(groups, ([agentId, group]) => {
      const last = group[49];
      return {
        agentId,
        data: group.slice(0, 50).map((row) => withTeamId(toListedTask(row))),
        nextCursor:
          group.length > 50 && last
            ? taskCursor("statusHolderSince", last, view?.paged)
            : null,
      };
    });
    return {
      data,
      nextAgent: partial ? (data.at(-1)?.agentId ?? null) : null,
      ...(view && { view: view.shown }),
    };
  }, readSnapshot);
}

export function agentTaskCounts(db: Queryable, caller: Caller) {
  return db
    .select({
      open: count(),
      blocked: sql`count(*) filter (where ${isBlockedColumn})`.mapWith(Number),
    })
    .from(task)
    .innerJoin(status, eq(status.id, task.statusId))
    .innerJoin(actor, eq(actor.id, task.holderId))
    .where(
      and(
        visibleTo(caller),
        openTasks,
        unarchivedTasks,
        eq(actor.kind, "agent"),
      ),
    );
}

export async function taskPage(
  db: Queryable,
  caller: Caller,
  query: PageOptions,
  now: Date,
): Promise<
  | TaskListPage
  | { problem: "not-found" | "view-filter-unsupported" }
  | { problem: "validation"; errors: ValidationIssue[] }
> {
  if (query.holderActivity && query.limit > 50) {
    const detail = "`holderActivity=true` needs a `limit` of at most 50.";
    const errors = [{ in: "query" as const, pointer: "/limit", detail }];
    return { problem: "validation", errors };
  }
  const view =
    query.view && (await readView(db, caller, query.view, now, "both"));
  if (view?.problem) return { problem: view.problem };
  const reader = caller.actor;
  const activity =
    query.activity === undefined ? null : myActivity(db, reader.id);
  const held = query.waiting === true || query.holder !== undefined;
  const sorted = sortOf(query.sort, activity, held);
  if (!sorted) {
    return {
      problem: "validation",
      errors: [
        {
          in: "query",
          pointer: "/sort",
          detail: `\`${query.sort}\` sorts only with ${query.sort === "myActivityAt" || query.sort === "-myActivityAt" ? "`activity`" : "`waiting=true` or `holder`"}.`,
        },
      ],
    };
  }
  const { descending, key } = sorted;
  const named = await locateNamedTasks(db, caller, {
    parent: query.parent,
    ancestor: query.ancestor,
    blocks: query.blocks,
    blockedBy: query.blockedBy,
  });
  if (!named) return { problem: "not-found" };
  let projectId: ProjectId | undefined;
  if (query.project !== undefined) {
    const lookup = await projectFor(
      db,
      caller,
      projectKeyIs(query.project),
      "read",
    );
    if ("problem" in lookup) return { problem: "not-found" };
    projectId = lookup.found.row.id;
  }
  const manual = query.sort === "manual";
  const teamId = manual
    ? (projectId ?? view?.projectId ?? undefined)
    : undefined;
  if (manual && (!teamId || (view && teamId !== view.projectId))) {
    const detail =
      "For `sort=manual`, specify one team using `team`, `project` or `view`.";
    const errors = [{ in: "query" as const, pointer: "/sort", detail }];
    return { problem: "validation", errors };
  }
  const { preview } = query;
  const match =
    preview && viewConditions(db, caller, preview, preview.filter, now);
  const paged = preview
    ? sha256(JSON.stringify([reader.id, preview, match?.day])).toString("hex")
    : view?.projectId === null
      ? JSON.stringify([view.paged, query.statusType])
      : view?.paged;
  const start = decodeTaskCursor(query, key, paged, teamId);
  if (!start.valid) return { problem: "validation", errors: start.errors };
  let inOutcome: SQL | undefined;
  if (query.outcome === "none") {
    inOutcome = isNull(task.outcomeId);
  } else if (query.outcome !== undefined) {
    const teams = await participatingTeams(db, caller, query.outcome);
    if (!teams.size) return { problem: "not-found" };
    inOutcome = and(
      eq(task.outcomeId, query.outcome),
      inArray(task.projectId, [...teams]),
    );
  }
  const actorOf = (filter: ActorId | "me") =>
    filter === "me" ? reader.id : filter;
  const after = start.after;
  const pullRequestState = pullRequestStateColumn(db);
  const direction = descending ? desc : asc;
  const afterKey =
    after === null
      ? undefined
      : descending
        ? sql`(${key.expression}, ${task.id}) < (${key.param(after.key)}, ${after.id}::uuid)`
        : sql`(${key.expression}, ${task.id}) > (${key.param(after.key)}, ${after.id}::uuid)`;
  const taskMatch =
    query.q === undefined ? undefined : searchCondition(query.q);
  const discussion = query.comments ? query.q : undefined;
  const commentMatch =
    discussion !== undefined
      ? inArray(
          task.id,
          sql`(select searched.task_id from ${comment} as searched where ${commentBodyCondition(discussion, true)})`,
        )
      : undefined;
  const rank =
    discussion !== undefined
      ? sql<number>`case when not (${taskMatch}) then 2 when ${searchCondition(discussion, true)} then 0 else 1 end`
      : sql<number>`0`;
  const column = query.statusType && inArray(status.type, query.statusType);
  const matches = and(...(match?.conditions ?? []));
  const order = [direction(key.expression), direction(task.id)];
  const limit = query.limit + 1;
  const teamScope = query.joined ? "joined" : "read";
  const byStatus =
    preview?.filter.length === 0 &&
    (query.sort === "priority" || query.sort === "-priority")
      ? sql`(select hit.id from ${status} cross join lateral (
        select ${task.id}, ${key.expression} as sort_key from ${task}
        where ${and(eq(task.statusId, status.id), unarchivedTasks, afterKey)}
        order by ${sql.join(order, sql`, `)} limit ${limit}
      ) hit where ${and(readsTeam(caller, status.projectId, teamScope), column)}
      order by ${direction(sql`hit.sort_key`)}, ${direction(sql`hit.id`)} limit ${limit})`
      : undefined;
  const candidates = db
    .select({
      id: task.id,
      matchRank: rank.as("match_rank"),
      sortKey: key.expression.as("sort_key"),
      myActivityAt: (activity
        ? sql`${activity.at}`
        : sql`null::timestamptz`
      ).as("page_activity_at"),
    })
    .from(task)
    .innerJoin(status, eq(status.id, task.statusId))
    .$dynamic();
  const page = (
    activity
      ? candidates.innerJoin(activity, eq(activity.taskId, task.id))
      : candidates
  )
    .where(
      and(
        readsTeam(caller, task.projectId, teamScope),
        view?.matching,
        byStatus ? inArray(task.id, byStatus) : matches,
        projectId === undefined ? undefined : eq(task.projectId, projectId),
        inOutcome,
        named.parent === undefined
          ? undefined
          : eq(task.parentId, named.parent),
        named.ancestor === undefined
          ? undefined
          : inArray(task.id, descendantsOf(named.ancestor)),
        named.blocks === undefined
          ? undefined
          : inArray(
              task.id,
              db
                .select({ id: dependency.blockerId })
                .from(dependency)
                .where(eq(dependency.blockedId, named.blocks)),
            ),
        named.blockedBy === undefined
          ? undefined
          : inArray(
              task.id,
              db
                .select({ id: dependency.blockedId })
                .from(dependency)
                .where(eq(dependency.blockerId, named.blockedBy)),
            ),
        blockedIs(query.blocked),
        query.waiting === undefined
          ? undefined
          : sql`${isWaitingColumn} = ${query.waiting}`,
        query.pullRequestState === undefined
          ? undefined
          : inArray(
              pullRequestState,
              query.pullRequestState === "open"
                ? ["open", "draft"]
                : [query.pullRequestState],
            ),
        query.pullRequest === undefined
          ? undefined
          : linksTo(query.pullRequest),
        query.status === undefined
          ? undefined
          : eq(task.statusId, query.status),
        column,
        query.open === undefined
          ? undefined
          : query.open
            ? openTasks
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
        query.subscriber === undefined
          ? undefined
          : exists(
              db
                .select({ found: sql`1` })
                .from(taskSubscriber)
                .where(
                  and(
                    eq(taskSubscriber.taskId, task.id),
                    eq(
                      taskSubscriber.userId,
                      actorOf(query.subscriber) as ActorId,
                    ),
                  ),
                ),
            ),
        query.creator === undefined
          ? undefined
          : eq(task.creatorId, actorOf(query.creator)),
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
        or(taskMatch, commentMatch),
        query.archived ? isNotNull(task.archivedAt) : unarchivedTasks,
        after?.rank === undefined
          ? afterKey
          : or(
              sql`${rank} > ${after.rank}`,
              and(sql`${rank} = ${after.rank}`, afterKey),
            ),
      ),
    )
    .orderBy(...(commentMatch ? [asc(sql`match_rank`)] : []), ...order)
    .limit(limit)
    .as("page");
  const relay = db
    .select({
      id: taskChange.id,
      at: taskChange.createdAt,
      actorId: taskChange.actorId,
    })
    .from(taskChange)
    .where(and(eq(taskChange.taskId, page.id), sql`${taskChange.relay}`))
    .orderBy(desc(taskChange.createdAt), desc(taskChange.id))
    .limit(1)
    .as("last_relay");
  const listed = tasksQuery(
    db,
    {
      waitingSince: waitingSinceColumn,
      duplicateOf: duplicateOf(caller),
      ...(query.rowContext && {
        parentIdentifier: parentIdentifierOf(caller),
      }),
      ...(query.holderActivity && {
        holderActivity: holderActivityColumn,
      }),
      ...(query.handoffLine && {
        statusName: sql<string>`${status.name}`,
        lastHandoff: sql<HandoffLine | null>`case when ${relay.id} is not null then json_build_object('at', ${relay.at}, 'actorId', ${relay.actorId}, 'body', left(${comment.body}, ${parsedLength})) end`,
      }),
      ...(discussion !== undefined && {
        matchedComment: sql<MatchedComment | null>`case when ${page.matchRank} = 2 then (select json_build_object('id', searched.id, 'body', searched.body) from ${comment} as searched where searched.task_id = ${task.id} and ${commentBodyCondition(discussion)} order by searched.created_at desc, searched.id desc limit 1) end`,
      }),
      matchRank: sql<number>`${page.matchRank}`,
      pullRequestState,
      cursorValue: key.instant
        ? cursorInstant(page.sortKey)
        : sql<string | number>`${page.sortKey}`,
      myActivityAt: sql<Date | null>`${page.myActivityAt}`.mapWith(
        task.updatedAt,
      ),
    },
    caller,
  )
    .innerJoin(page, eq(page.id, task.id))
    .orderBy(
      ...(commentMatch ? [asc(page.matchRank)] : []),
      direction(page.sortKey),
      direction(page.id),
    );
  const rows = await (query.handoffLine
    ? listed
        .leftJoinLateral(relay, sql`true`)
        .leftJoin(
          comment,
          and(eq(comment.changeId, relay.id), isNull(comment.deletedAt)),
        )
    : listed);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    data: items.map((row) => toListedTask(row, discussion)),
    nextCursor:
      rows.length > query.limit && last
        ? taskCursor(
            query.sort,
            last,
            paged,
            teamId,
            commentMatch ? last.matchRank : undefined,
            query.joined || undefined,
          )
        : null,
    ...(view && { view: view.shown }),
  };
}

export { isWaitingColumn, lastBlockerFinish, readView };
