import {
  Dependency,
  DependencyId,
  type TaskChange,
  TaskChangeId,
  TaskId,
  TaskIdentifier,
  type TaskRef,
} from "@resolay/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Reader } from "../auth/scopes.ts";
import {
  addDependency,
  type CycleStep,
  type DependencyRefusal,
  type DependencyWrite,
  dependencyHistory,
  type EdgeEdit,
  type EdgeNeighbors,
  removeDependency,
} from "../domain/dependencies.ts";
import {
  type Dependent,
  type Edge,
  type GraphNode,
  pathAlong,
} from "../domain/graph.ts";
import type { NewEvent, Refusable } from "../events/log.ts";
import type { Transaction } from "./client.ts";
import { holdEachTeam } from "./held-teams.ts";
import { holdCallerRole, lockTaskGraph } from "./locks.ts";
import { dependency, project, task } from "./schema.ts";
import {
  dependentsWhere,
  insertTaskChanges,
  locateTask,
  readableBy,
} from "./tasks.ts";

type NotFound = { problem: "not-found" };

const DependencyDraft = z.object({
  id: DependencyId,
  blockedChange: TaskChangeId,
  blockerChange: TaskChangeId,
  at: z.coerce.number().transform((ms) => new Date(ms).toISOString()),
});

async function draftDependency(tx: Transaction) {
  const { rows } = await tx.execute(
    sql`SELECT uuidv7() AS id, uuidv7() AS "blockedChange", uuidv7() AS "blockerChange", (extract(epoch from date_trunc('milliseconds', clock_timestamp())) * 1000)::bigint AS at`,
  );
  return DependencyDraft.parse(rows[0]);
}

async function locatePair(
  tx: Transaction,
  reader: Reader,
  ref: TaskRef,
  blockerRef: TaskRef,
): Promise<{ blockedId: TaskId; blockerId: TaskId } | null> {
  const blocked = await locateTask(tx, reader, ref);
  const blocker = blocked && (await locateTask(tx, reader, blockerRef));
  return blocked && blocker
    ? { blockedId: blocked.id, blockerId: blocker.id }
    : null;
}

export async function editPair<Result>(
  tx: Transaction,
  reader: Reader,
  ref: TaskRef,
  blockerRef: TaskRef,
  edit: (...pair: Parameters<typeof locatePair>) => Promise<Result>,
): Promise<Result | { refusal: NotFound }> {
  const missing: { refusal: NotFound } = { refusal: { problem: "not-found" } };
  const located = await locateTask(tx, reader, ref);
  if (!located) return missing;
  const caller = await holdCallerRole(tx, reader, { team: located.projectId });
  await lockTaskGraph(tx);
  const blocked = await locateTask(tx, caller, ref);
  const blocker = blocked && (await locateTask(tx, caller, blockerRef));
  if (!blocker) return missing;
  const teams = [blocked.projectId, blocker.projectId];
  const held = await holdEachTeam(tx, caller, teams);
  return held ? edit(tx, caller, ref, blockerRef) : missing;
}

async function loadPair(
  tx: Transaction,
  { blockedId, blockerId }: { blockedId: TaskId; blockerId: TaskId },
): Promise<{
  blocked: Dependent;
  blocker: Dependent;
  existing: Dependency | null;
}> {
  const loaded = await dependentsWhere(
    tx,
    inArray(task.id, [...new Set([blockedId, blockerId])]),
  );
  const find = (id: TaskId) => {
    const found = loaded.find((entry) => entry.task.id === id);
    if (!found) throw new Error(`The task ${id} vanished under the graph lock`);
    return found;
  };
  const [row] = await tx
    .select()
    .from(dependency)
    .where(
      and(
        eq(dependency.blockerId, blockerId),
        eq(dependency.blockedId, blockedId),
      ),
    );
  return {
    blocked: find(blockedId),
    blocker: find(blockerId),
    existing: row
      ? Dependency.parse({ ...row, createdAt: row.createdAt.toISOString() })
      : null,
  };
}

function nodeOf({
  task: { id, identifier, projectId, outcomeId },
  statusType,
}: Dependent): GraphNode {
  return { id, identifier, projectId, outcomeId, statusType };
}

async function cycleThrough(
  tx: Transaction,
  reader: Reader,
  blocker: Dependent,
  blocked: Dependent,
): Promise<CycleStep[] | null> {
  const { rows } = await tx.execute<{ blocker_id: string; blocked_id: string }>(
    sql`WITH RECURSIVE reach(blocker_id, blocked_id) AS (SELECT blocker_id, blocked_id FROM ${dependency} WHERE blocker_id = ${blocked.task.id} UNION SELECT next.blocker_id, next.blocked_id FROM ${dependency} AS next JOIN reach ON next.blocker_id = reach.blocked_id) SELECT blocker_id, blocked_id FROM reach`,
  );
  const edges: Edge[] = rows.map((row) => ({
    blockerId: TaskId.parse(row.blocker_id),
    blockedId: TaskId.parse(row.blocked_id),
  }));
  const path = pathAlong(edges, blocked.task.id, blocker.task.id);
  if (!path) return null;
  const named = await tx
    .select({
      id: task.id,
      key: project.key,
      number: task.number,
      readable: readableBy(reader),
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(inArray(task.id, path));
  const steps = new Map(
    named.map((row): [TaskId, CycleStep] => [
      row.id,
      row.readable
        ? TaskIdentifier.parse(`${row.key}-${row.number}`)
        : { id: row.id, hidden: true },
    ]),
  );
  return [blocker.task.id, ...path].map((id) => {
    const step = steps.get(id);
    if (!step) throw new Error(`The task ${id} vanished under the graph lock`);
    return step;
  });
}

async function neighborsOf(
  tx: Transaction,
  { blocked, blocker }: { blocked: Dependent; blocker: Dependent },
): Promise<EdgeNeighbors> {
  const blocking = await tx
    .select({ id: dependency.blockedId })
    .from(dependency)
    .where(eq(dependency.blockerId, blocker.task.id));
  return {
    blockersOfBlocked: blocked.blockers.map((node) => node.id),
    blockedByBlocker: blocking.map((row) => row.id),
  };
}

async function recordHistory(
  tx: Transaction,
  changes: readonly TaskChange[],
  at: string,
): Promise<void> {
  const ids = changes.map((change) => change.taskId);
  await tx
    .select({ id: task.id })
    .from(task)
    .where(inArray(task.id, ids))
    .orderBy(asc(task.id))
    .for("update");
  await tx
    .update(task)
    .set({ version: sql`${task.version} + 1`, updatedAt: new Date(at) })
    .where(inArray(task.id, ids));
  await insertTaskChanges(tx, changes);
}

export async function linkTasks(
  tx: Transaction,
  caller: Reader,
  ref: TaskRef,
  blockerRef: TaskRef,
): Promise<
  Refusable<
    Pick<DependencyWrite, "dependency" | "created">,
    DependencyRefusal | NotFound
  >
> {
  const by = caller.actor;
  const pair = await locatePair(tx, caller, ref, blockerRef);
  if (!pair) return { refusal: { problem: "not-found" } };
  await lockTaskGraph(tx);
  const loaded = await loadPair(tx, pair);
  const { blocked, blocker, existing } = loaded;
  const cycle =
    existing || pair.blockerId === pair.blockedId
      ? null
      : await cycleThrough(tx, caller, blocker, blocked);
  const draft = await draftDependency(tx);
  const outcome = addDependency(
    nodeOf(blocker),
    blocked,
    existing,
    cycle,
    draft,
    by,
  );
  if ("problem" in outcome) return { refusal: outcome };
  if (outcome.created) {
    const { dependency: created } = outcome;
    const neighbors = await neighborsOf(tx, loaded);
    await tx.insert(dependency).values({
      ...created,
      createdAt: new Date(created.createdAt),
    });
    await recordHistory(
      tx,
      dependencyHistory(pair, neighbors, "link", by, draft),
      draft.at,
    );
  }
  return { result: outcome, events: outcome.events };
}

export async function unlinkTasks(
  tx: Transaction,
  caller: Reader,
  ref: TaskRef,
  blockerRef: TaskRef,
): Promise<Refusable<null, NotFound>> {
  const by = caller.actor;
  const pair = await locatePair(tx, caller, ref, blockerRef);
  if (!pair) return { refusal: { problem: "not-found" } };
  await lockTaskGraph(tx);
  const loaded = await loadPair(tx, pair);
  const { blocked, blocker, existing } = loaded;
  const events = removeDependency(existing, nodeOf(blocker), blocked, by);
  if (existing) {
    const draft = await draftDependency(tx);
    await recordHistory(
      tx,
      dependencyHistory(
        pair,
        await neighborsOf(tx, loaded),
        "unlink",
        by,
        draft,
      ),
      draft.at,
    );
    await tx
      .delete(dependency)
      .where(
        and(
          eq(dependency.blockerId, existing.blockerId),
          eq(dependency.blockedId, existing.blockedId),
        ),
      );
  }
  return { result: null, events };
}

const edgeWrites = { link: linkTasks, unlink: unlinkTasks };

export async function editDependencies(
  tx: Transaction,
  caller: Reader,
  edits: readonly EdgeEdit[],
): Promise<Refusable<null, DependencyRefusal | NotFound>> {
  const events: NewEvent[] = [];
  for (const { edit, blocked, blocker } of edits) {
    const written = await edgeWrites[edit](tx, caller, blocked, blocker);
    if ("refusal" in written) return written;
    events.push(...written.events);
  }
  return { result: null, events };
}
