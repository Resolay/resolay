import { isDeepStrictEqual } from "node:util";
import {
  type CreateMilestone,
  Milestone,
  MilestoneId,
  type MilestoneList,
  type OutcomeId,
  type UpdateMilestone,
} from "@resolay/schema";
import { and, asc, desc, eq, inArray, lt, type SQL } from "drizzle-orm";
import type { Refusable } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import { pageOf } from "../http/pagination.ts";
import {
  type Database,
  one,
  readSnapshot,
  type Transaction,
} from "./client.ts";
import { canReadOutcome } from "./outcome-visibility.ts";
import {
  callerInSnapshot,
  lockOutcomeWrite,
  participatingTeams,
} from "./outcomes.ts";
import { planningTags } from "./planning-tag.ts";
import { milestone, requiredTask } from "./schema.ts";
import { holdSelectedTasks, requireSelectedTasks } from "./task-selection.ts";

export const staleMilestone = {
  problem: "precondition-failed",
  title: "The milestone changed since the etag in If-Match",
} as const;

export const staleMilestones = {
  problem: "precondition-failed",
  title: "The project's milestones changed since the etag in If-Match",
} as const;

type Refusal =
  | typeof staleMilestone
  | typeof staleMilestones
  | {
      problem:
        | "not-found"
        | "outcome-archived"
        | "task-archived"
        | "task-in-milestone";
    };

async function shown(
  tx: Transaction,
  caller: Caller,
  where: SQL | undefined,
  limit = 1,
) {
  const rows = await tx
    .select()
    .from(milestone)
    .where(and(where, canReadOutcome(caller, milestone.outcomeId)))
    .orderBy(desc(milestone.id))
    .limit(limit);
  const tag = await planningTags(tx);
  return rows.map((row) =>
    Milestone.parse({ ...row, etag: tag("milestone", row.id, row.version) }),
  );
}

async function setTag(tx: Transaction, outcomeId: OutcomeId) {
  const rows = await tx
    .select({ id: milestone.id })
    .from(milestone)
    .where(eq(milestone.outcomeId, outcomeId))
    .orderBy(asc(milestone.id));
  const tag = await planningTags(tx);
  return tag("milestones", outcomeId, ...rows.map(({ id }) => id));
}

export function findMilestone(
  db: Database,
  authenticated: Caller,
  id: MilestoneId,
): Promise<Milestone | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return null;
    const [found] = await shown(tx, caller, eq(milestone.id, id));
    return found ?? null;
  }, readSnapshot);
}

export function listMilestones(
  db: Database,
  authenticated: Caller,
  outcomeId: OutcomeId,
  after: string | null,
  limit: number,
): Promise<MilestoneList | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller || !(await participatingTeams(tx, caller, outcomeId)).size)
      return null;
    const ofProject = eq(milestone.outcomeId, outcomeId);
    const older = after ? lt(milestone.id, after) : undefined;
    const rows = await shown(tx, caller, and(ofProject, older), limit + 1);
    const page = pageOf(rows, limit, (row) => row);
    return { ...page, etag: await setTag(tx, outcomeId) };
  }, readSnapshot);
}

export async function createMilestone(
  tx: Transaction,
  authenticated: Caller,
  outcomeId: OutcomeId,
  { taskIds, ...fields }: CreateMilestone,
  expectedTag: string,
): Promise<Refusable<{ id: MilestoneId }, Refusal>> {
  const access = await lockOutcomeWrite(tx, authenticated, { id: outcomeId });
  if (!access?.row) return { refusal: { problem: "not-found" } };
  const teams = access.current;
  const tasks = await holdSelectedTasks(tx, [outcomeId], teams, taskIds);
  if (!tasks) return { refusal: { problem: "not-found" } };
  if (expectedTag !== (await setTag(tx, outcomeId)))
    return { refusal: staleMilestones };
  if (access.row.archivedAt)
    return { refusal: { problem: "outcome-archived" } };
  if (tasks.some(({ archivedAt }) => archivedAt))
    return { refusal: { problem: "task-archived" } };
  const taken = and(
    eq(requiredTask.outcomeId, outcomeId),
    inArray(requiredTask.taskId, taskIds),
    requiredTask.included,
  );
  if (await tx.$count(requiredTask, taken))
    return { refusal: { problem: "task-in-milestone" } };
  const { id: milestoneId } = one(
    await tx
      .insert(milestone)
      .values({ ...fields, outcomeId })
      .returning({ id: milestone.id }),
  );
  const actorId = access.caller.actor.id;
  const parent = { milestoneId, outcomeId };
  await requireSelectedTasks(tx, parent, tasks, actorId);
  return { result: { id: MilestoneId.parse(milestoneId) }, events: [] };
}

export async function updateMilestone(
  tx: Transaction,
  authenticated: Caller,
  id: MilestoneId,
  patch: UpdateMilestone,
  expectedTag: string,
): Promise<Refusable<{ id: MilestoneId }, Refusal>> {
  const [stored] = await tx
    .select({ outcomeId: milestone.outcomeId })
    .from(milestone)
    .where(
      and(
        eq(milestone.id, id),
        canReadOutcome(authenticated, milestone.outcomeId),
      ),
    );
  const access =
    stored &&
    (await lockOutcomeWrite(tx, authenticated, { id: stored.outcomeId }));
  if (!access?.row) return { refusal: { problem: "not-found" } };
  const [row] = await tx
    .select()
    .from(milestone)
    .where(eq(milestone.id, id))
    .for("update");
  if (!row) return { refusal: { problem: "not-found" } };
  const tag = await planningTags(tx);
  if (expectedTag !== tag("milestone", id, row.version))
    return { refusal: staleMilestone };
  if (access.row.archivedAt)
    return { refusal: { problem: "outcome-archived" } };
  if (!isDeepStrictEqual({ ...row, ...patch }, row))
    await tx
      .update(milestone)
      .set({ ...patch, version: row.version + 1 })
      .where(eq(milestone.id, id));
  return { result: { id }, events: [] };
}
