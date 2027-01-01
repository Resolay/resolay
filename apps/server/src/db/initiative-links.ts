import {
  type InitiativeId,
  InitiativeOutcome,
  type InitiativeOutcomeList,
  type OutcomeId,
} from "@resolay/schema";
import { and, desc, eq, lt, type SQL, sql } from "drizzle-orm";
import type { Refusable } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import { pageOf } from "../http/pagination.ts";
import { type Database, readSnapshot, type Transaction } from "./client.ts";
import { lockTaskGraph } from "./locks.ts";
import { canReadOutcome } from "./outcome-visibility.ts";
import { callerInSnapshot, lockOutcomeWrite } from "./outcomes.ts";
import { planningTags } from "./planning-tag.ts";
import {
  initiative,
  initiativeOutcome,
  outcome,
  requiredTask,
  task,
} from "./schema.ts";

export async function changeContributor(
  tx: Transaction,
  {
    initiativeId,
    outcomeId,
    linked,
  }: { initiativeId: string; outcomeId: OutcomeId; linked: boolean },
): Promise<"changed" | "unchanged" | "missing" | "home"> {
  await lockTaskGraph(tx);
  const [contributor] = await tx
    .select({ id: outcome.id })
    .from(outcome)
    .where(eq(outcome.id, outcomeId))
    .for("key share");
  const [plan] = await tx
    .select({ home: initiative.homeOutcomeId })
    .from(initiative)
    .where(
      and(eq(initiative.id, initiativeId), eq(initiative.withdrawn, false)),
    )
    .for("share");
  if (!contributor || !plan) return "missing";
  if (plan.home === outcomeId) return "home";
  const link = and(
    eq(initiativeOutcome.initiativeId, initiativeId),
    eq(initiativeOutcome.outcomeId, outcomeId),
  );
  const [stored] = await tx
    .select({ linked: initiativeOutcome.linked })
    .from(initiativeOutcome)
    .where(link)
    .for("update");
  if ((stored?.linked ?? false) === linked) return "unchanged";
  if (stored)
    await tx
      .update(initiativeOutcome)
      .set({ linked, version: sql`${initiativeOutcome.version} + 1` })
      .where(link);
  else
    await tx
      .insert(initiativeOutcome)
      .values({ initiativeId, outcomeId, linked });
  await tx.execute(sql`
    with placed as (
      select required_task.id, task.project_id, task.outcome_id
      from ${requiredTask}
      join ${task} on task.id = required_task.task_id
      where required_task.initiative_id = ${initiativeId}
        and task.outcome_id = ${outcomeId}
        and (required_task.last_team_id, required_task.last_outcome_id)
          is distinct from (task.project_id, task.outcome_id)
      order by required_task.id for no key update of required_task
    )
    update ${requiredTask}
    set last_team_id = placed.project_id, last_outcome_id = placed.outcome_id
    from placed where required_task.id = placed.id
  `);
  return "changed";
}

export const staleLink = {
  problem: "precondition-failed",
  title: "The project's link changed since the etag in If-Match",
} as const;

type Refusal =
  | typeof staleLink
  | {
      problem:
        | "not-found"
        | "outcome-archived"
        | "initiative-withdrawn"
        | "home-outcome-linked";
    };

async function visibleLinks(
  tx: Transaction,
  caller: Caller,
  id: InitiativeId,
  where?: SQL,
  limit = 1,
) {
  const rows = await tx
    .select({
      id: outcome.id,
      name: outcome.name,
      linked: sql<boolean>`coalesce(${initiativeOutcome.linked}, false)`,
      version: sql<number>`coalesce(${initiativeOutcome.version}, 0)`,
      home: initiative.homeOutcomeId,
      withdrawn: initiative.withdrawn,
    })
    .from(initiative)
    .innerJoin(outcome, canReadOutcome(caller, outcome.id))
    .leftJoin(
      initiativeOutcome,
      and(
        eq(initiativeOutcome.initiativeId, initiative.id),
        eq(initiativeOutcome.outcomeId, outcome.id),
      ),
    )
    .where(
      and(
        eq(initiative.id, id),
        canReadOutcome(caller, initiative.homeOutcomeId),
        where,
      ),
    )
    .orderBy(desc(outcome.id))
    .limit(limit);
  const tag = await planningTags(tx);
  return rows.map((row) => ({
    ...row,
    etag: tag("initiative-outcome", id, row.id, `${row.linked}`, row.version),
  }));
}

export function findInitiativeOutcome(
  db: Database,
  authenticated: Caller,
  id: InitiativeId,
  outcomeId: OutcomeId,
): Promise<InitiativeOutcome | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return null;
    const named = eq(outcome.id, outcomeId);
    const [found] = await visibleLinks(tx, caller, id, named);
    return found ? InitiativeOutcome.parse(found) : null;
  }, readSnapshot);
}

export function listInitiativeOutcomes(
  db: Database,
  authenticated: Caller,
  id: InitiativeId,
  after: string | null,
  limit: number,
): Promise<InitiativeOutcomeList | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller || !(await visibleLinks(tx, caller, id)).length) return null;
    const linked = and(
      initiativeOutcome.linked,
      after ? lt(outcome.id, after as OutcomeId) : undefined,
    );
    const rows = await visibleLinks(tx, caller, id, linked, limit + 1);
    return pageOf(rows, limit, (row) => InitiativeOutcome.parse(row));
  }, readSnapshot);
}

export async function saveInitiativeOutcome(
  tx: Transaction,
  authenticated: Caller,
  id: InitiativeId,
  outcomeId: OutcomeId,
  linked: boolean,
  expectedTag: string,
): Promise<Refusable<{ id: OutcomeId }, Refusal>> {
  const named = eq(outcome.id, outcomeId);
  const [seen] = await visibleLinks(tx, authenticated, id, named);
  const access =
    seen &&
    (await lockOutcomeWrite(tx, authenticated, {
      id: seen.home,
      linkedIds: [outcomeId],
    }));
  const [current] = access
    ? await visibleLinks(tx, access.caller, id, named)
    : [];
  if (!access || !current) return { refusal: { problem: "not-found" } };
  if (current.etag !== expectedTag) return { refusal: staleLink };
  if (access.rows.some(({ archivedAt }) => archivedAt))
    return { refusal: { problem: "outcome-archived" } };
  if (current.withdrawn)
    return { refusal: { problem: "initiative-withdrawn" } };
  const change = { initiativeId: id, outcomeId, linked };
  if (
    linked !== current.linked &&
    (await changeContributor(tx, change)) === "home"
  )
    return { refusal: { problem: "home-outcome-linked" } };
  return { result: { id: outcomeId }, events: [] };
}
