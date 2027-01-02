import { isDeepStrictEqual } from "node:util";
import {
  type CreateInitiative,
  Initiative,
  InitiativeId,
  type InitiativeList,
  type OutcomeId,
  type UpdateInitiative,
} from "@resolay/schema";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  isNotNull,
  isNull,
  lt,
  ne,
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
} from "./schema.ts";
import { holdSelectedTasks, requireSelectedTasks } from "./task-selection.ts";

type Refusal =
  | {
      problem:
        | "not-found"
        | "outcome-archived"
        | "task-archived"
        | "initiative-withdrawn";
    }
  | { problem: "precondition-failed" | "actor-not-member"; title: string };

const ineligibleOwner = {
  problem: "actor-not-member",
  title:
    "The owner must be an active member of a participating team you can see, or an active person when such a team is public",
} as const;

export const staleInitiative = {
  problem: "precondition-failed",
  title: "The initiative changed since the etag in If-Match",
} as const;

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
    .select({ id: initiative.id, withdrawn: initiative.withdrawn })
    .from(initiative)
    .where(eq(initiative.homeOutcomeId, home))
    .orderBy(asc(initiative.id));
  const tag = await planningTags(tx);
  const state = rows.flatMap(({ id, withdrawn }) =>
    withdrawn ? [id, "withdrawn"] : [id],
  );
  return tag("initiatives", home, ...state);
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
  id: OutcomeId,
  { withdrawn, linked }: { withdrawn: boolean; linked: boolean },
  after: string | null,
  limit: number,
): Promise<InitiativeList | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller || !(await participatingTeams(tx, caller, id)).size)
      return null;
    const links = tx
      .select({ id: initiativeOutcome.initiativeId })
      .from(initiativeOutcome)
      .where(
        and(
          eq(initiativeOutcome.initiativeId, initiative.id),
          eq(initiativeOutcome.outcomeId, id),
          initiativeOutcome.linked,
        ),
      );
    const rows = await shown(
      tx,
      caller,
      and(
        linked
          ? and(ne(initiative.homeOutcomeId, id), exists(links))
          : eq(initiative.homeOutcomeId, id),
        eq(initiative.withdrawn, withdrawn),
        after ? lt(initiative.id, after) : undefined,
      ),
      limit + 1,
    );
    const page = pageOf(rows, limit, (row) => row);
    return { ...page, etag: await setTag(tx, id) };
  }, readSnapshot);
}

export async function createInitiative(
  tx: Transaction,
  authenticated: Caller,
  home: OutcomeId,
  { taskIds, linkedOutcomeIds, ownerId, ...fields }: CreateInitiative,
  expectedTag: string,
): Promise<Refusable<{ id: InitiativeId }, Refusal>> {
  const linked = new Set(linkedOutcomeIds);
  linked.delete(home);
  const access = await lockOutcomeWrite(tx, authenticated, {
    id: home,
    linkedIds: [...linked],
    leadId: ownerId,
  });
  const [owner] = await tx
    .select({ kind: actor.kind })
    .from(actor)
    .where(eq(actor.id, ownerId));
  if (!access?.row || !owner || owner.kind === "system")
    return { refusal: { problem: "not-found" } };
  const outcomeIds = [home, ...linked];
  const teams = access.reached;
  const tasks = await holdSelectedTasks(tx, outcomeIds, teams, taskIds);
  if (!tasks) return { refusal: { problem: "not-found" } };
  if (expectedTag !== (await setTag(tx, home))) return { refusal: staleSet };
  if (access.rows.some(({ archivedAt }) => archivedAt))
    return { refusal: { problem: "outcome-archived" } };
  if (tasks.some(({ archivedAt }) => archivedAt))
    return { refusal: { problem: "task-archived" } };
  if (access.leadTeams.isDisjointFrom(access.current))
    return { refusal: ineligibleOwner };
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
  await tx
    .insert(initiativeOutcome)
    .values(outcomeIds.map((outcomeId) => ({ initiativeId, outcomeId })));
  const actorId = access.caller.actor.id;
  await requireSelectedTasks(tx, { initiativeId }, tasks, actorId);
  return { result: { id: InitiativeId.parse(initiativeId) }, events: [] };
}

export async function updateInitiative(
  tx: Transaction,
  authenticated: Caller,
  id: InitiativeId,
  patch: UpdateInitiative,
  expectedTag: string,
): Promise<Refusable<{ id: InitiativeId }, Refusal>> {
  const [stored] = await tx
    .select({ home: initiative.homeOutcomeId })
    .from(initiative)
    .where(
      and(
        eq(initiative.id, id),
        canReadOutcome(authenticated, initiative.homeOutcomeId),
      ),
    );
  const access =
    stored &&
    (await lockOutcomeWrite(tx, authenticated, {
      id: stored.home,
      leadId: patch.ownerId,
    }));
  if (!access?.row) return { refusal: { problem: "not-found" } };
  const [found] = await tx
    .select({ row: initiative, ownerKind: actor.kind })
    .from(initiative)
    .innerJoin(actor, eq(actor.id, patch.ownerId ?? initiative.ownerId))
    .where(eq(initiative.id, id))
    .for("update", { of: initiative });
  if (!found || found.ownerKind === "system")
    return { refusal: { problem: "not-found" } };
  const { row, ownerKind } = found;
  const tag = await planningTags(tx);
  if (expectedTag !== tag("initiative", id, row.version))
    return { refusal: staleInitiative };
  if (access.row.archivedAt)
    return { refusal: { problem: "outcome-archived" } };
  if (row.withdrawn && patch.withdrawn !== false)
    return { refusal: { problem: "initiative-withdrawn" } };
  const next = { ...row, ...patch, ownerKind };
  if (
    next.ownerId !== row.ownerId &&
    access.leadTeams.isDisjointFrom(access.current)
  )
    return { refusal: ineligibleOwner };
  if (!isDeepStrictEqual(next, row))
    await tx
      .update(initiative)
      .set({ ...patch, ownerKind, version: row.version + 1 })
      .where(eq(initiative.id, id));
  return { result: { id }, events: [] };
}
