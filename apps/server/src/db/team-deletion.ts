import {
  type ActorId,
  type ProjectId,
  ProjectKey,
  type TeamDeletionBlocker,
  type TeamDeletionPreview,
  type TeamDeletionReceipt,
} from "@resolay/schema";
import { and, eq, exists, isNull, or, type SQL, sql } from "drizzle-orm";
import { audit } from "../auth/audit.ts";
import type { Reader } from "../auth/scopes.ts";
import { sameHash, sha256 } from "../auth/secrets.ts";
import type { ClientInfo } from "../auth/sessions.ts";
import { projectAccessChanged } from "../events/actor-events.ts";
import { newEvent, type Refusable } from "../events/log.ts";
import { openedOrNull, type SecretKey, seal } from "../secret-box.ts";
import { one, type Queryable, type Transaction } from "./client.ts";
import { holdCallerRole, lockTaskGraph } from "./locks.ts";
import {
  managesTeam,
  type ProjectRefusal,
  projectFor,
  readsTeam,
  type TeamReader,
} from "./projects.ts";
import {
  actor,
  chatIntegration,
  chatPing,
  comment,
  dependency,
  eventLogHead,
  outcome,
  outcomeTeam,
  project,
  projectMember,
  savedView,
  status,
  task,
  taskPullRequest,
  template,
  webhookSubscription,
} from "./schema.ts";
import { findUserRow, toUser } from "./users.ts";

type Counts = TeamDeletionPreview["counts"];
type Blockers = TeamDeletionPreview["blockers"];
type Preview = Omit<TeamDeletionPreview, "token" | "counts"> & {
  reasons: TeamDeletionBlocker[];
};

async function countRemoval(tx: Transaction, id: ProjectId) {
  return one(
    (
      await tx.execute<Counts>(sql`
      with own_tasks as materialized (
        select id, status_id, archived_at from ${task} where project_id = ${id}
      ), project_counts as (
        select count(*) filter (where lead_team_id = ${id})::int as led,
          count(*) filter (where lead_team_id <> ${id})::int as shared
        from ${outcomeTeam} join ${outcome} on outcome_id = outcome.id where team_id = ${id}
      )
      select
        count(*) filter (where archived_at is null and type not in ('completed', 'canceled'))::int as "openTasks",
        count(*) filter (where archived_at is null and type in ('completed', 'canceled'))::int as "closedTasks",
        count(*) filter (where archived_at is not null)::int as "archivedTasks",
        (select count(*)::int from own_tasks join ${comment} on task_id = own_tasks.id where deleted_at is null) as comments,
        (select led from project_counts) as "ledProjects",
        (select shared from project_counts) as "sharedProjects",
        (select count(*)::int from ${projectMember} join ${actor} on actor_id = actor.id
          where project_id = ${id} and kind = 'human') as people,
        (select count(*)::int from ${projectMember} join ${actor} on actor_id = actor.id
          where project_id = ${id} and kind = 'agent') as agents,
        (select count(*)::int from ${webhookSubscription} where team_id = ${id}) as webhooks,
        (select count(*)::int from ${chatIntegration} where project_id = ${id}) as channels,
        (select count(*)::int from ${savedView} where project_id = ${id} and shared) as "sharedViews",
        (select count(*)::int from ${template} where team_id = ${id}) as templates,
        (select count(*)::int from own_tasks join ${taskPullRequest} on task_id = own_tasks.id) as "pullRequestLinks"
      from own_tasks join ${status} on status_id = status.id
    `)
    ).rows,
  );
}

type LinkSummary = Omit<Blockers, "ledProjects"> & { fingerprint: string };

async function crossTeamLinks(
  tx: Transaction,
  id: ProjectId,
  reader: TeamReader,
) {
  return one(
    (
      await tx.execute<LinkSummary>(sql`
      with own_tasks as materialized (
        select id, parent_id from ${task} where project_id = ${id}
      ), edges(kind, edge_id, from_id, to_id) as (
        select 'parent', null::uuid, id, parent_id from own_tasks where parent_id is not null
        union all
        select 'parent', null::uuid, child.id, own_tasks.id
        from own_tasks join ${task} child on child.parent_id = own_tasks.id
        union all
        select 'dependency', edge.id, edge.blocker_id, edge.blocked_id
        from own_tasks join ${dependency} edge on edge.blocker_id = own_tasks.id
        union all
        select 'dependency', edge.id, edge.blocker_id, edge.blocked_id
        from own_tasks join ${dependency} edge on edge.blocked_id = own_tasks.id
      ), readable_teams as (
        select ${project.id} from ${project} where ${readsTeam(reader, project.id)}
      ), endpoints as (
        select edges.*, source.project_id as from_team, target.project_id as to_team,
          source.number as from_number, target.number as to_number,
          source.title as from_title, target.title as to_title,
          source_team.key as from_key, target_team.key as to_key,
          source.project_id in (select id from readable_teams)
            and target.project_id in (select id from readable_teams) as readable
        from edges
        join ${task} source on source.id = from_id
        join ${task} target on target.id = to_id
        join ${project} source_team on source_team.id = source.project_id
        join ${project} target_team on target_team.id = target.project_id
        where source.project_id <> target.project_id
      ), links as (
        select kind, edge_id, from_id, to_id, from_team, to_team, readable,
          case when readable then json_build_object(
            'id', from_id, 'identifier', from_key || '-' || from_number, 'title', from_title
          ) end as source,
          case when readable then json_build_object(
            'id', to_id, 'identifier', to_key || '-' || to_number, 'title', to_title
          ) end as target
        from endpoints
      ), ranked as (
        select *, row_number() over (partition by readable order by kind, from_id, to_id) as place
        from links
      )
      select coalesce(json_agg(json_build_object('kind', kind, 'from', source, 'to', target)
        order by place) filter (where readable and place <= 50), '[]') as "taskLinks",
        count(*) filter (where readable)::int as "readableTaskLinkCount",
        coalesce(bool_or(not readable), false) as "requiresWorkspaceOwnerReview",
        encode(sha256(convert_to(coalesce(json_agg(links order by kind, from_id, to_id)::text, '[]'),
          'UTF8')), 'hex') as fingerprint
      from ranked as links
    `)
    ).rows,
  );
}

async function previewState(
  tx: Transaction,
  callerId: ActorId,
  where: SQL,
): Promise<ProjectRefusal | { preview: Preview; digest: string }> {
  const user = await findUserRow(tx, callerId);
  if (!user || user.deactivatedAt !== null)
    return { problem: "not-found" } as const;
  const caller = {
    actor: toUser(user),
    owner: user.owner,
    authority: "full",
    visits: true,
  } as const;
  const lookup = await projectFor(tx, caller, where, "manage");
  if ("problem" in lookup) return lookup;
  const { id, name, key, visibility, deletionGeneration } = lookup.found.row;
  const team = { id, name, key: ProjectKey.parse(key), visibility };
  const { fingerprint, ...links } = await crossTeamLinks(tx, id, caller);
  const restorable = exists(
    restorableTeams(tx, caller, eq(project.id, outcomeTeam.teamId)),
  );
  const led = await tx
    .select({
      id: outcome.id,
      name: outcome.name,
      archived: sql<boolean>`${outcome.archivedAt} is not null`,
      shared: sql<boolean>`count(*) > 1`,
      otherTeamsDeleted: sql<boolean>`bool_and(${outcomeTeam.teamId} = ${id} or ${restorable})`,
    })
    .from(outcomeTeam)
    .innerJoin(outcome, eq(outcomeTeam.outcomeId, outcome.id))
    .where(eq(outcome.leadTeamId, id))
    .groupBy(outcome.id)
    .orderBy(outcome.id);
  const ledProjects = led.flatMap(({ shared, ...item }) =>
    shared ? [item] : [],
  );
  const projectsToDelete = led
    .flatMap(({ shared, id, name, archived }) =>
      shared ? [] : [{ id, name, archived }],
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const reasons: TeamDeletionBlocker[] = [];
  if (ledProjects.length) reasons.push("ledProjects");
  if (links.readableTaskLinkCount || links.requiresWorkspaceOwnerReview)
    reasons.push("taskLinks");
  const preview: Preview = {
    team,
    removesPersonalViewsAndFavorites: true,
    projectsToDelete,
    blockers: { ...links, ledProjects },
    reasons,
  };
  const digest = sha256(
    JSON.stringify([
      "team-deletion-preview",
      callerId,
      deletionGeneration,
      preview,
      led.map(({ id }) => id),
      fingerprint,
    ]),
  ).toString("base64url");
  return { preview, digest };
}

export async function teamDeletionPreview(
  tx: Transaction,
  callerId: ActorId,
  where: SQL,
  secretKey: SecretKey,
): Promise<ProjectRefusal | TeamDeletionPreview> {
  const state = await previewState(tx, callerId, where);
  if ("problem" in state) return state;
  return confirmedPreview(tx, state, secretKey);
}

async function confirmedPreview(
  tx: Transaction,
  state: { preview: Preview; digest: string },
  secretKey: SecretKey,
) {
  return {
    ...state.preview,
    counts: await countRemoval(tx, state.preview.team.id),
    token: seal(secretKey, state.digest).toString("base64url"),
  };
}

export async function matchesTeamDeletionPreview(
  tx: Transaction,
  callerId: ActorId,
  teamId: ProjectId,
  token: string,
  secretKey: SecretKey,
): Promise<boolean> {
  const state = await previewState(tx, callerId, eq(project.id, teamId));
  return "digest" in state && matchesDigest(token, secretKey, state.digest);
}

function matchesDigest(token: string, secretKey: SecretKey, expected: string) {
  if (!/^[A-Za-z0-9_-]{95}$/.test(token)) return false;
  const digest = openedOrNull(secretKey, Buffer.from(token, "base64url"));
  if (digest === null) return false;
  return sameHash(Buffer.from(digest), Buffer.from(expected));
}

const beforeDeadline = sql`${project.deletionDeadline} > clock_timestamp() and ${project.removalStartedAt} is null`;

export function restorableTeams(db: Queryable, caller: Reader, where?: SQL) {
  return storedTeams(db, caller).where(
    and(beforeDeadline, managesTeam(caller), where),
  );
}

function storedTeams(db: Queryable, caller: Reader) {
  return db
    .select({
      id: project.id,
      row: project,
      ledProjects: sql<number>`(select count(*)::int from ${outcomeTeam}
        join ${outcome} on outcome_id = outcome.id
        where team_id = ${project.id} and lead_team_id = ${project.id})`,
      manages: managesTeam(caller),
      joined: projectMember.role,
    })
    .from(project)
    .innerJoin(
      actor,
      and(eq(actor.id, caller.actor.id), isNull(actor.deactivatedAt)),
    )
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.projectId, project.id),
        eq(projectMember.actorId, caller.actor.id),
      ),
    );
}

export async function storedTeamRefusal(
  db: Queryable,
  caller: Reader,
  id: ProjectId,
): Promise<ProjectRefusal | null> {
  const [access] = await storedTeams(db, caller).where(
    and(eq(project.id, id), or(isNull(project.deletedAt), beforeDeadline)),
  );
  if (
    !access ||
    (!access.manages && !access.joined && access.row.visibility === "private")
  )
    return { problem: "not-found" };
  return access.manages ? null : { problem: "forbidden" };
}

type Refusal =
  | ProjectRefusal
  | {
      problem: "team-changed" | "team-not-empty";
      preview?: TeamDeletionPreview;
      blockers?: TeamDeletionBlocker[];
    };
export type TeamChange =
  | { key: string; token: string }
  | { generation: number };

export async function changeTeamDeletion(
  tx: Transaction,
  reader: Reader,
  where: SQL,
  change: TeamChange,
  secretKey: SecretKey,
  client: ClientInfo,
): Promise<Refusable<TeamDeletionReceipt, Refusal>> {
  const caller = await holdCallerRole(tx, reader);
  const by = caller.actor;
  await lockTaskGraph(tx);
  const [team] = await tx.select().from(project).where(where).for("update");
  const missing = { refusal: { problem: "not-found" } } as const;
  if (!team) return missing;
  const { id } = team;
  const members = await tx
    .select({ id: actor.id, kind: actor.kind })
    .from(projectMember)
    .innerJoin(actor, eq(actor.id, projectMember.actorId))
    .where(eq(projectMember.projectId, id))
    .orderBy(projectMember.actorId)
    .for("share", { of: projectMember });
  const subject = { type: "project", id } as const;
  const generation = team.deletionGeneration + 1;
  const restore = "generation" in change;
  let deadline = team.deletionDeadline;
  if (restore) {
    const refusal = await storedTeamRefusal(tx, caller, id);
    if (refusal) return { refusal };
    if (!deadline && team.deletionGeneration === 0) return missing;
    if (!deadline || team.deletionGeneration !== change.generation)
      return { refusal: { problem: "team-changed" } };
    const head = one(await tx.select().from(eventLogHead).for("update"));
    await tx
      .update(project)
      .set({
        deletedAt: null,
        deletionDeadline: null,
        deletionGeneration: generation,
        skipDeliveryThroughSeq: head.lastSeq,
      })
      .where(eq(project.id, id));
  } else {
    const state = await previewState(tx, by.id, eq(project.id, id));
    if ("problem" in state) return { refusal: state };
    const blockers = state.preview.reasons;
    const stale =
      change.key !== team.key ||
      !matchesDigest(change.token, secretKey, state.digest);
    if (stale || blockers.length)
      return {
        refusal: {
          problem: stale ? "team-changed" : "team-not-empty",
          preview: await confirmedPreview(tx, state, secretKey),
          blockers,
        },
      };
    const updated = one(
      (
        await tx.execute<{ deadline: string }>(sql`
          update ${project} set deleted_at = stamp, deletion_deadline = stamp + interval '720 hours',
            deletion_generation = ${generation} from (select clock_timestamp() as stamp) as deletion
          where id = ${id} returning deletion_deadline as deadline
        `)
      ).rows,
    );
    deadline = new Date(updated.deadline);
    await tx.execute(sql`
      update ${webhookSubscription} set disabled_reason = 'paused'
      where team_id = ${id} and disabled_reason is null
    `);
    await tx.execute(sql`
      with paused as (
        update ${chatIntegration} set disabled_reason = 'paused'
        where project_id = ${id} and disabled_reason is null
      )
      delete from ${chatPing} where state = 'pending'
        and integration_id in (select id from ${chatIntegration} where project_id = ${id})
    `);
  }
  const detail = { teamId: id, deletionDeadline: deadline.toISOString() };
  await audit(tx, {
    action: restore ? "teamRestore" : "teamDelete",
    outcome: "success",
    actorId: by.id,
    userId: by.id,
    client,
    detail,
  });
  return {
    result: { ...detail, generation },
    events: [
      newEvent(
        restore ? "project.restored" : "project.deleted",
        by,
        subject,
        detail,
        id,
      ),
      ...members.flatMap((member) =>
        projectAccessChanged(
          by,
          member,
          restore ? { added: id } : { removed: id },
        ),
      ),
    ],
  };
}
