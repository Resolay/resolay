import type { ProjectId } from "@resolay/schema";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { audit } from "../auth/audit.ts";
import { newEvent, systemActor, transactWithEvents } from "../events/log.ts";
import type { Database, Transaction } from "./client.ts";
import { queryFailure } from "./query-failure.ts";
import {
  chatIntegration,
  comment,
  dependency,
  favorite,
  initiative,
  initiativeOutcome,
  label,
  labelGroup,
  milestone,
  notification,
  notificationEmail,
  outcome,
  outcomeTeam,
  project,
  projectMember,
  removedPullRequest,
  requiredTask,
  savedView,
  status,
  task,
  taskAlias,
  taskChange,
  taskLabel,
  taskPullRequest,
  taskSubscriber,
  teamPullRequestStatus,
  template,
  viewPreferences,
  webhookSubscription,
} from "./schema.ts";

const due = sql`${project.deletionDeadline} <= clock_timestamp() and ${project.removalFinishedAt} is null`;

export async function purgeDueTeams(
  db: Database,
  afterPart?: () => Promise<boolean>,
) {
  const teams = await db
    .select({ id: project.id, generation: project.deletionGeneration })
    .from(project)
    .where(due)
    .orderBy(
      sql`${project.removalStartedAt} is null`,
      project.deletionDeadline,
      project.id,
    );
  for (const { id, generation } of teams) {
    let more = true;
    while (more) {
      try {
        more = (await purgePart(db, id, generation)).result;
      } catch (error) {
        process.stderr.write(
          `Team ${id} removal failed: ${queryFailure(error) ?? error}\n`,
        );
        more = false;
      }
      if (afterPart && !(await afterPart())) return;
    }
  }
}

async function checkLinks(tx: Transaction, id: ProjectId, batch?: SQL) {
  const { rows } = await tx.execute<{ kind: string }>(sql`
    select 'lead' as kind from ${outcomeTeam} join ${outcome} on outcome_id = outcome.id
      where team_id = ${id} and lead_team_id = ${id}
        and exists (select from ${outcomeTeam} other where other.outcome_id = outcome.id and other.team_id <> ${id})
    union all
    select links.kind from ${task} own cross join lateral (
      select 'parent', own.parent_id where own.parent_id is not null
      union all select 'parent', id from ${task} where parent_id = own.id
      union all select 'dependency', blocked_id from ${dependency} where blocker_id = own.id
      union all select 'dependency', blocker_id from ${dependency} where blocked_id = own.id
    ) links(kind, other)
    where own.project_id = ${id} ${batch ? sql`and own.id = ${batch}` : sql``}
      and (select project_id from ${task} where id = links.other) <> ${id}
    limit 1
  `);
  if (rows[0]) throw Error(`Removal stopped at a ${rows[0].kind} link`);
}

const anyOf = (rows: { id: string }[]) =>
  sql`any(${sql.param(rows.map(({ id }) => id))}::uuid[])`;

async function lockRequiredTasks(tx: Transaction, affected: SQL) {
  return tx
    .select({ id: requiredTask.id })
    .from(requiredTask)
    .where(affected)
    .orderBy(requiredTask.id)
    .for("update");
}

async function lockPlans(tx: Transaction, id: ProjectId) {
  const outcomes = anyOf(
    await tx
      .select({ id: outcome.id })
      .from(outcome)
      .innerJoin(outcomeTeam, eq(outcomeTeam.outcomeId, outcome.id))
      .where(and(eq(outcomeTeam.teamId, id), eq(outcome.leadTeamId, id)))
      .orderBy(outcome.id)
      .for("update", { of: outcome }),
  );
  const initiatives = anyOf(
    await tx
      .select({ id: initiative.id })
      .from(initiative)
      .where(sql`${initiative.homeOutcomeId} = ${outcomes}`)
      .orderBy(initiative.id)
      .for("update"),
  );
  const milestones = anyOf(
    await tx
      .select({ id: milestone.id })
      .from(milestone)
      .where(sql`${milestone.outcomeId} = ${outcomes}`)
      .orderBy(milestone.id)
      .for("update"),
  );
  await tx
    .select({ id: initiativeOutcome.initiativeId })
    .from(initiativeOutcome)
    .where(
      sql`${initiativeOutcome.initiativeId} = ${initiatives} or ${initiativeOutcome.outcomeId} = ${outcomes}`,
    )
    .orderBy(initiativeOutcome.initiativeId, initiativeOutcome.outcomeId)
    .for("update");
  const lost = sql`(${requiredTask.lastTeamId} = ${id} or ${requiredTask.lastOutcomeId} = ${outcomes})`;
  const locked = anyOf(
    await lockRequiredTasks(
      tx,
      sql`${requiredTask.initiativeId} = ${initiatives} or ${requiredTask.milestoneId} = ${milestones} or ${lost}`,
    ),
  );
  await tx
    .update(requiredTask)
    .set({ lastTeamId: null, lastOutcomeId: null })
    .where(and(sql`${requiredTask.id} = ${locked}`, lost));
}

async function removeTasks(tx: Transaction, id: ProjectId, batch: SQL) {
  await lockRequiredTasks(tx, sql`${requiredTask.taskId} = ${batch}`);
  await tx.execute(sql`
    update ${task} set parent_id = null where project_id = ${id}
      and parent_id is not null and (id = ${batch} or parent_id = ${batch})
  `);
  await tx.execute(sql`
    delete from ${dependency} where blocker_id = ${batch} or blocked_id = ${batch}
  `);
  await tx.execute(sql`
    with removing as (
      select array(select id from ${notification} where task_id = ${batch}) as ids
    ), affected as (
      select id, array(select n from unnest(notification_ids) n where n <> all(ids)) as kept
      from ${notificationEmail}, removing where notification_ids && ids
      order by id for update
    ), trimmed as (
      update ${notificationEmail} e set notification_ids = kept from affected
      where e.id = affected.id and cardinality(kept) > 0
    )
    delete from ${notificationEmail} e using affected
    where e.id = affected.id and cardinality(kept) = 0
  `);
  for (const table of [
    notification,
    taskSubscriber,
    comment,
    taskChange,
    taskLabel,
    taskPullRequest,
    removedPullRequest,
  ])
    await tx.delete(table).where(sql`${table.taskId} = ${batch}`);
  await tx
    .delete(task)
    .where(and(eq(task.projectId, id), sql`${task.id} = ${batch}`));
  await tx.delete(taskAlias).where(sql`${taskAlias.taskId} = ${batch}`);
}

function purgePart(db: Database, id: ProjectId, generation: number) {
  return transactWithEvents(db, async (tx) => {
    const [team] = await tx
      .select()
      .from(project)
      .where(and(eq(project.id, id), due))
      .for("update", { skipLocked: true });
    if (!team?.deletionDeadline || team.deletionGeneration !== generation)
      return { result: false, events: [] };
    if (!team.removalStartedAt) {
      await checkLinks(tx, id);
      const started = await tx
        .update(project)
        .set({ removalStartedAt: sql`clock_timestamp()` })
        .where(and(eq(project.id, id), due))
        .returning({ id: project.id });
      return { result: started.length > 0, events: [] };
    }
    const tasks = await tx
      .select({ id: task.id })
      .from(task)
      .where(eq(task.projectId, id))
      .orderBy(task.id)
      .limit(250)
      .for("update");
    const batch = anyOf(tasks);
    await checkLinks(tx, id, batch);
    if (tasks.length) {
      await removeTasks(tx, id, batch);
      return { result: true, events: [] };
    }
    await lockPlans(tx, id);
    await tx.execute(sql`
      delete from ${outcome} using ${outcomeTeam}
      where outcome_id = outcome.id and team_id = ${id} and lead_team_id = ${id}
    `);
    for (const table of [favorite, template, webhookSubscription, outcomeTeam])
      await tx.delete(table).where(eq(table.teamId, id));
    for (const table of [
      viewPreferences,
      savedView,
      chatIntegration,
      teamPullRequestStatus,
      label,
      labelGroup,
      status,
      projectMember,
    ])
      await tx.delete(table).where(eq(table.projectId, id));
    await tx
      .update(project)
      .set({
        name: "",
        description: null,
        agentGuidance: null,
        visibility: "private",
        nextNumber: 1,
        mergedDefaultOnly: false,
        removalFinishedAt: sql`clock_timestamp()`,
      })
      .where(eq(project.id, id));
    const by = await systemActor(tx);
    await audit(tx, {
      action: "teamPurge",
      outcome: "success",
      actorId: by.id,
      detail: {
        teamId: id,
        deletionDeadline: team.deletionDeadline.toISOString(),
      },
    });
    const subject = { type: "project", id } as const;
    return {
      result: false,
      events: [newEvent("project.purged", by, subject, { teamId: id }, id)],
    };
  });
}
