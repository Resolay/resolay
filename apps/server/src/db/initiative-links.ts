import type { OutcomeId } from "@resolay/schema";
import { and, eq, sql } from "drizzle-orm";
import type { Transaction } from "./client.ts";
import { lockTaskGraph } from "./locks.ts";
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
