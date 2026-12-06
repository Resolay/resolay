import {
  Dependency,
  DependencyId,
  TaskId,
  TaskIdentifier,
  type TaskRef,
  type User,
} from "@resolay/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  addDependency,
  type DependencyRefusal,
  type DependencyWrite,
  removeDependency,
} from "../domain/dependencies.ts";
import { type Dependent, type Edge, pathAlong } from "../domain/graph.ts";
import type { Refusable } from "../events/log.ts";
import type { Transaction } from "./client.ts";
import { lockTaskGraph } from "./locks.ts";
import { dependency, project, task } from "./schema.ts";
import { dependentsWhere, locateTask } from "./tasks.ts";

type NotFound = { problem: "not-found" };

const DependencyDraft = z.object({
  id: DependencyId,
  at: z.coerce.number().transform((ms) => new Date(ms).toISOString()),
});

async function draftDependency(tx: Transaction) {
  const { rows } = await tx.execute(
    sql`SELECT uuidv7() AS id, (extract(epoch from date_trunc('milliseconds', clock_timestamp())) * 1000)::bigint AS at`,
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

function nodeOf({ task: { id, identifier }, statusType }: Dependent) {
  return { id, identifier, statusType };
}

async function cycleThrough(
  tx: Transaction,
  blocker: Dependent,
  blocked: Dependent,
): Promise<TaskIdentifier[] | null> {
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
    .select({ id: task.id, key: project.key, number: task.number })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(inArray(task.id, path));
  const identifiers = new Map(
    named.map((row) => [row.id, `${row.key}-${row.number}`]),
  );
  return [blocker.task.id, ...path].map((id) =>
    TaskIdentifier.parse(identifiers.get(id)),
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
  const { blocked, blocker, existing } = await loadPair(tx, pair);
  const cycle =
    existing || pair.blockerId === pair.blockedId
      ? null
      : await cycleThrough(tx, blocker, blocked);
  const outcome = addDependency(
    nodeOf(blocker),
    blocked,
    existing,
    cycle,
    await draftDependency(tx),
    by,
  );
  if ("problem" in outcome) return { refusal: outcome };
  if (outcome.created) {
    const { dependency: created } = outcome;
    await tx.insert(dependency).values({
      ...created,
      createdAt: new Date(created.createdAt),
    });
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
  const { blocked, blocker, existing } = await loadPair(tx, pair);
  const events = removeDependency(existing, nodeOf(blocker), blocked, by);
  if (existing) {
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
