import {
  Dependency,
  DependencyId,
  type TaskChange,
  TaskChangeId,
  TaskId,
  TaskIdentifier,
  type TaskRef,
  type User,
} from "@resolay/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  addDependency,
  type CycleStep,
  type DependencyRefusal,
  type DependencyWrite,
  dependencyHistory,
  type EdgeNeighbors,
  removeDependency,
} from "../domain/dependencies.ts";
import {
  type Dependent,
  type Edge,
  type GraphNode,
  pathAlong,
} from "../domain/graph.ts";
import type { Refusable } from "../events/log.ts";
import type { Transaction } from "./client.ts";
import { lockTaskGraph } from "./locks.ts";
import { dependency, project, task, taskChange } from "./schema.ts";
import { dependentsWhere, locateTask, visibleTo } from "./tasks.ts";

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
  user: User,
  ref: TaskRef,
  blockerRef: TaskRef,
): Promise<{ blockedId: TaskId; blockerId: TaskId } | null> {
  const blocked = await locateTask(tx, user, ref);
  const blocker = blocked && (await locateTask(tx, user, blockerRef));
  return blocked && blocker
    ? { blockedId: blocked.id, blockerId: blocker.id }
    : null;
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
  task: { id, identifier, projectId },
  statusType,
}: Dependent): GraphNode {
  return { id, identifier, projectId, statusType };
}

async function cycleThrough(
  tx: Transaction,
  user: User,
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
  const readable = visibleTo(user) ?? sql`true`;
  const named = await tx
    .select({
      id: task.id,
      key: project.key,
      number: task.number,
      readable: sql<boolean>`${readable}`,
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
): Promise<void> {
  const ids = changes.map((change) => change.taskId).sort();
  await tx
    .select({ id: task.id })
    .from(task)
    .where(inArray(task.id, ids))
    .orderBy(asc(task.id))
    .for("update");
  for (const { taskId, createdAt } of changes) {
    await tx
      .update(task)
      .set({
        version: sql`${task.version} + 1`,
        updatedAt: new Date(createdAt),
      })
      .where(eq(task.id, taskId));
  }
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

export async function linkTasks(
  tx: Transaction,
  by: User,
  ref: TaskRef,
  blockerRef: TaskRef,
): Promise<
  Refusable<
    Pick<DependencyWrite, "dependency" | "created">,
    DependencyRefusal | NotFound
  >
> {
  const pair = await locatePair(tx, by, ref, blockerRef);
  if (!pair) return { refusal: { problem: "not-found" } };
  await lockTaskGraph(tx);
  const loaded = await loadPair(tx, pair);
  const { blocked, blocker, existing } = loaded;
  const cycle =
    existing || pair.blockerId === pair.blockedId
      ? null
      : await cycleThrough(tx, by, blocker, blocked);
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
      dependencyHistory(pair, neighbors, true, by, draft),
    );
  }
  return { result: outcome, events: outcome.events };
}

export async function unlinkTasks(
  tx: Transaction,
  by: User,
  ref: TaskRef,
  blockerRef: TaskRef,
): Promise<Refusable<null, NotFound>> {
  const pair = await locatePair(tx, by, ref, blockerRef);
  if (!pair) return { refusal: { problem: "not-found" } };
  await lockTaskGraph(tx);
  const loaded = await loadPair(tx, pair);
  const { blocked, blocker, existing } = loaded;
  const events = removeDependency(existing, nodeOf(blocker), blocked, by);
  if (existing) {
    await recordHistory(
      tx,
      dependencyHistory(
        pair,
        await neighborsOf(tx, loaded),
        false,
        by,
        await draftDependency(tx),
      ),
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
