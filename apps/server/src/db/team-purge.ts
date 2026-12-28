import type { ProjectId, TaskId } from "@resolay/schema";
import { and, eq, sql } from "drizzle-orm";
import { audit } from "../auth/audit.ts";
import { newEvent, systemActor, transactWithEvents } from "../events/log.ts";
import { type Database, one, type Transaction } from "./client.ts";
import { queryFailure } from "./query-failure.ts";
import {
  answerTaskIds,
  chatIntegration,
  comment,
  dependency,
  favorite,
  idempotencyKey,
  label,
  labelGroup,
  notification,
  notificationEmail,
  outcome,
  outcomeTeam,
  project,
  projectMember,
  removedPullRequest,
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

async function checkLinks(tx: Transaction, id: ProjectId) {
  const { rows } = await tx.execute<{ kind: string | null }>(sql`
    select case
      when exists (select from ${outcomeTeam} join ${outcome} on outcome_id = outcome.id
        where team_id = ${id} and lead_team_id = ${id}) then 'lead'
      when exists (select from ${task} child join ${task} parent on child.parent_id = parent.id
        where (child.project_id = ${id}) <> (parent.project_id = ${id})) then 'parent'
      when exists (select from ${dependency}
        join ${task} a on blocker_id = a.id join ${task} b on blocked_id = b.id
        where (a.project_id = ${id}) <> (b.project_id = ${id})) then 'dependency'
    end as kind
  `);
  const { kind } = one(rows);
  if (kind) throw Error(`Removal stopped at a ${kind} link`);
}

async function removeTasks(tx: Transaction, id: ProjectId, ids: TaskId[]) {
  const batch = sql`any(${sql.param(ids)}::uuid[])`;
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
  for (const table of [notification, taskSubscriber])
    await tx.delete(table).where(sql`${table.taskId} = ${batch}`);
  const deleteReplies = sql`
    delete from ${comment} c where c.task_id = ${batch} and c.parent_id is not null
      and not exists (select from ${comment} r where r.parent_id = c.id and r.task_id = c.task_id and r.task_id = ${batch})
  `;
  while ((await tx.execute(deleteReplies)).rowCount) {}
  for (const table of [
    comment,
    taskChange,
    taskLabel,
    taskPullRequest,
    removedPullRequest,
  ])
    await tx.delete(table).where(sql`${table.taskId} = ${batch}`);
  await tx
    .delete(idempotencyKey)
    .where(sql`${answerTaskIds} && ${sql.param(ids)}::text[]`);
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
    await checkLinks(tx, id);
    if (tasks.length) {
      await removeTasks(
        tx,
        id,
        tasks.map(({ id }) => id),
      );
      return { result: true, events: [] };
    }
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
