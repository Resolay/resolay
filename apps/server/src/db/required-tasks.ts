import type { OutcomeId, ProjectId, TaskId } from "@resolay/schema";
import { sql } from "drizzle-orm";
import type { NewEvent } from "../events/log.ts";
import type { Transaction } from "./client.ts";
import { initiativeOutcome, requiredTask, task } from "./schema.ts";

type Place = { teamId: ProjectId; outcomeId: OutcomeId | null };

function originalPlaces(events: readonly NewEvent[]): Map<TaskId, Place> {
  const places = new Map<TaskId, Place>();
  for (const event of events) {
    if (event.type !== "task.updated") continue;
    const { object, previous } = event.data;
    const { projectId, outcomeId } = previous;
    if (projectId === undefined && outcomeId === undefined) continue;
    if (places.has(object.id)) continue;
    places.set(object.id, {
      teamId: projectId ?? object.projectId,
      outcomeId: outcomeId === undefined ? object.outcomeId : outcomeId,
    });
  }
  return places;
}

export async function saveRequiredTaskPlaces(
  tx: Transaction,
  events: readonly NewEvent[],
): Promise<void> {
  const original = originalPlaces(events);
  if (original.size === 0) return;
  const places = [...original.values()];
  const taskIds = sql.param([...original.keys()]);
  const teamIds = sql.param(places.map(({ teamId }) => teamId));
  const outcomeIds = sql.param(places.map(({ outcomeId }) => outcomeId));
  await tx.execute(sql`
    with original as (
      select * from unnest(${taskIds}::uuid[], ${teamIds}::uuid[], ${outcomeIds}::uuid[])
        as moved(task_id, team_id, outcome_id)
    ), placed as (
      select required_task.id, place.team_id, place.outcome_id
      from original
      join ${task} on task.id = original.task_id
      join ${requiredTask} on required_task.task_id = original.task_id
      cross join lateral (
        select seen.team_id, seen.outcome_id
        from (values
          (1, task.project_id, task.outcome_id),
          (2, original.team_id, original.outcome_id)
        ) as seen(choice, team_id, outcome_id)
        where seen.outcome_id in (required_task.outcome_id, required_task.last_outcome_id) or exists (
          select from ${initiativeOutcome} link
          where link.initiative_id = required_task.initiative_id
            and link.outcome_id = seen.outcome_id and link.linked
        )
        order by seen.choice limit 1
      ) place
      where (required_task.last_team_id, required_task.last_outcome_id)
        is distinct from (place.team_id, place.outcome_id)
      order by required_task.id for no key update of required_task
    )
    update ${requiredTask} set last_team_id = placed.team_id, last_outcome_id = placed.outcome_id
    from placed where required_task.id = placed.id
  `);
}
