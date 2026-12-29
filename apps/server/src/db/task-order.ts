import type { ProjectKey, ReorderTask } from "@resolay/schema";
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Caller } from "../http/caller.ts";
import type { Transaction } from "./client.ts";
import { holdCallerRole } from "./locks.ts";
import {
  projectKeyIs,
  reachesStoredPrivateTeam,
  readsTeam,
} from "./projects.ts";
import { project, task } from "./schema.ts";
import { holdViewTeam } from "./views.ts";

const spacing = 10n ** 18n;
const step = 10n ** 9n;
export const manualKey = sql<string>`coalesce(${task.manualKey}, ${task.number}::numeric * 1000000000000000000)`;

class NoSpace extends Error {}

export async function reorderTask(
  tx: Transaction,
  authenticated: Caller,
  key: ProjectKey,
  move: ReorderTask,
) {
  const missing = { problem: "not-found" } as const;
  const [seen] = await tx
    .select({
      id: project.id,
      member: reachesStoredPrivateTeam(authenticated, project.id),
    })
    .from(project)
    .where(and(projectKeyIs(key), readsTeam(authenticated, project.id)));
  if (!seen) return missing;

  const { taskId } = move;
  const before = "before" in move;
  const anchor = before ? move.before : move.after;
  const ids = anchor ? [taskId, anchor] : [taskId];
  const inTeam = eq(task.projectId, seen.id);

  const named = (on: Transaction) =>
    on
      .select({ id: task.id, key: manualKey })
      .from(task)
      .where(and(inTeam, inArray(task.id, ids), isNull(task.archivedAt)))
      .orderBy(task.id);
  const visitor = async () =>
    (await named(tx)).length === ids.length
      ? ({ problem: "forbidden" } as const)
      : missing;
  if (!seen.member) return visitor();

  const caller = await holdCallerRole(tx, authenticated);
  const [team] = await tx
    .select({ next: project.nextNumber })
    .from(project)
    .where(and(eq(project.id, seen.id), isNull(project.deletedAt)))
    .for("no key update");
  if (!team) return missing;
  const access = await holdViewTeam(tx, caller, seen.id);
  if (!access) return missing;
  if (!access.isMember) return visitor();
  const end = BigInt(team.next) * spacing;

  async function place(on: Transaction) {
    const rows = await named(on).for("no key update");
    if (rows.length !== ids.length) return missing;
    const pivot = BigInt(rows.find((row) => row.id === anchor)?.key ?? end);
    const [nearest] = await on
      .select({ id: task.id, key: manualKey })
      .from(task)
      .where(and(inTeam, (before ? lt : gt)(manualKey, String(pivot))))
      .orderBy((before ? desc : asc)(manualKey))
      .limit(1);
    if (nearest?.id === taskId) return { changed: false };
    const other = BigInt(nearest?.key ?? (before ? 0n : end));
    const [lo, hi] = before ? [other, pivot] : [pivot, other];
    if (hi - lo <= 1n) throw new NoSpace();
    let position = (lo + hi) / 2n;
    if (lo === 0n && hi > step) position = hi - step;
    if (hi === end && end - lo > step) position = lo + step;
    await on
      .update(task)
      .set({ manualKey: String(position) })
      .where(eq(task.id, taskId));
    return { changed: true };
  }

  try {
    return await tx.transaction(place);
  } catch (error) {
    if (!(error instanceof NoSpace)) throw error;
    await tx.execute(
      sql`select id from task where ${inTeam} order by id for no key update`,
    );
    if ((await named(tx)).length !== ids.length) return missing;
    await tx.execute(sql`
      with ranked as (
        select id, -row_number() over (order by ${manualKey}) as rank
        from task where ${inTeam}
      )
      update task set manual_key = ranked.rank from ranked where task.id = ranked.id`);
    await tx
      .update(task)
      .set({ manualKey: sql`-${task.manualKey} * 1000000000000000000` })
      .where(inTeam);
    return place(tx);
  }
}
