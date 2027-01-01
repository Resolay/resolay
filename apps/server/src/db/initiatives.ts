import {
  type CreateInitiative,
  Initiative,
  InitiativeId,
  type InitiativeList,
  type OutcomeId,
} from "@resolay/schema";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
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
import { readsTeam } from "./projects.ts";
import {
  actor,
  initiative,
  initiativeOutcome,
  outcomeTeam,
  project,
  projectMember,
  requiredTask,
  scopeDecision,
  task,
} from "./schema.ts";
import { lockTaskRows } from "./tasks.ts";

type Refusal =
  | { problem: "not-found" | "outcome-archived" | "task-archived" }
  | { problem: "precondition-failed" | "actor-not-member"; title: string };

export const staleSet = {
  problem: "precondition-failed",
  title: "The project's initiatives changed since the etag in If-Match",
} as const;

async function shown(
  tx: Transaction,
  caller: Caller,
  where: SQL | undefined,
  limit = 1,
) {
  const ownerTeams = tx
    .select({ id: outcomeTeam.teamId })
    .from(outcomeTeam)
    .innerJoin(project, eq(project.id, outcomeTeam.teamId))
    .innerJoin(actor, eq(actor.id, initiative.ownerId))
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.projectId, project.id),
        eq(projectMember.actorId, actor.id),
      ),
    )
    .where(
      and(
        eq(outcomeTeam.outcomeId, initiative.homeOutcomeId),
        readsTeam(caller, outcomeTeam.teamId),
        isNull(actor.deactivatedAt),
        or(
          isNotNull(projectMember.actorId),
          and(eq(actor.kind, "human"), eq(project.visibility, "public")),
        ),
      ),
    );
  const rows = await tx
    .select({
      row: initiative,
      ownerNeedsReassignment: sql<boolean>`not ${exists(ownerTeams)}`,
    })
    .from(initiative)
    .where(and(where, canReadOutcome(caller, initiative.homeOutcomeId)))
    .orderBy(desc(initiative.id))
    .limit(limit);
  const tag = await planningTags(tx);
  return rows.map(({ row, ownerNeedsReassignment }) =>
    Initiative.parse({
      ...row,
      ownerNeedsReassignment,
      etag: tag("initiative", row.id, row.version),
    }),
  );
}

async function setTag(tx: Transaction, home: OutcomeId) {
  const rows = await tx
    .select({ id: initiative.id })
    .from(initiative)
    .where(eq(initiative.homeOutcomeId, home))
    .orderBy(asc(initiative.id));
  const tag = await planningTags(tx);
  return tag("initiatives", home, ...rows.map(({ id }) => id));
}

export function findInitiative(
  db: Database,
  authenticated: Caller,
  id: InitiativeId,
): Promise<Initiative | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return null;
    const [found] = await shown(tx, caller, eq(initiative.id, id));
    return found ?? null;
  }, readSnapshot);
}

export function listInitiatives(
  db: Database,
  authenticated: Caller,
  home: OutcomeId,
  after: string | null,
  limit: number,
): Promise<InitiativeList | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller || !(await participatingTeams(tx, caller, home)).size)
      return null;
    const rows = await shown(
      tx,
      caller,
      and(
        eq(initiative.homeOutcomeId, home),
        after ? lt(initiative.id, after) : undefined,
      ),
      limit + 1,
    );
    const page = pageOf(rows, limit, (row) => row);
    return { ...page, etag: await setTag(tx, home) };
  }, readSnapshot);
}

export async function createInitiative(
  tx: Transaction,
  authenticated: Caller,
  home: OutcomeId,
  { taskIds, ownerId, ...fields }: CreateInitiative,
  expectedTag: string,
): Promise<Refusable<{ id: InitiativeId }, Refusal>> {
  const access = await lockOutcomeWrite(tx, authenticated, {
    id: home,
    leadId: ownerId,
  });
  const [owner] = await tx
    .select({ kind: actor.kind })
    .from(actor)
    .where(eq(actor.id, ownerId));
  if (!access?.row || !owner || owner.kind === "system")
    return { refusal: { problem: "not-found" } };
  const selected = [...new Set(taskIds)];
  await lockTaskRows(tx, selected, "share");
  const tasks = await tx
    .select({
      taskId: task.id,
      lastTeamId: task.projectId,
      archivedAt: task.archivedAt,
    })
    .from(task)
    .where(
      and(
        inArray(task.id, selected),
        eq(task.outcomeId, home),
        inArray(task.projectId, [...access.current]),
      ),
    );
  if (tasks.length !== selected.length)
    return { refusal: { problem: "not-found" } };
  if (expectedTag !== (await setTag(tx, home))) return { refusal: staleSet };
  if (access.row.archivedAt)
    return { refusal: { problem: "outcome-archived" } };
  if (tasks.some(({ archivedAt }) => archivedAt))
    return { refusal: { problem: "task-archived" } };
  if (access.leadTeams.isDisjointFrom(access.current))
    return {
      refusal: {
        problem: "actor-not-member",
        title:
          "The owner must be an active member of a participating team you can see, or an active person when such a team is public",
      },
    };
  const created = one(
    await tx
      .insert(initiative)
      .values({
        ...fields,
        homeOutcomeId: home,
        ownerId,
        ownerKind: owner.kind,
      })
      .returning({ id: initiative.id }),
  );
  const initiativeId = created.id;
  await tx.insert(initiativeOutcome).values({ initiativeId, outcomeId: home });
  const required = await tx
    .insert(requiredTask)
    .values(
      tasks.map(({ taskId, lastTeamId }) => ({
        initiativeId,
        taskId,
        origin: "initial" as const,
        lastTeamId,
        lastOutcomeId: home,
      })),
    )
    .returning({ requiredTaskId: requiredTask.id });
  await tx.insert(scopeDecision).values(
    required.map(({ requiredTaskId }) => ({
      requiredTaskId,
      version: 1,
      action: "initial" as const,
      actorId: access.caller.actor.id,
    })),
  );
  return { result: { id: InitiativeId.parse(initiativeId) }, events: [] };
}
