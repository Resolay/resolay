import {
  ActorSummary,
  type CreateProject,
  defaultStatusColors,
  JoinedProject,
  type Project,
  ProjectId,
  ProjectKey,
  ProjectMember,
  type ProjectRole,
  ProjectSnapshot,
  type PullRequestStage,
  PullRequestStatuses,
  Status,
  type StatusId,
  suggestTeamKey,
  type UpdateProject,
  type WorkspaceRoleWithOwner,
  withTeamId,
} from "@resolay/schema";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import {
  actsAsWorkspaceAdmin,
  actsAsWorkspaceOwner,
  type Reader,
} from "../auth/scopes.ts";
import { type EventActor, type NewEvent, newEvent } from "../events/log.ts";
import { one, type Queryable, type Transaction } from "./client.ts";
import {
  activeProject,
  actor,
  agent,
  appUser,
  project,
  projectKey,
  projectMember,
  status,
  task,
  teamPullRequestStatus,
} from "./schema.ts";
import { holdsAdminRole, holdsOwnerFlag } from "./users.ts";

export const defaultStatuses = [
  { name: "Backlog", type: "backlog", color: defaultStatusColors.backlog },
  { name: "Todo", type: "unstarted", color: defaultStatusColors.unstarted },
  { name: "In Progress", type: "started", color: defaultStatusColors.started },
  { name: "Done", type: "completed", color: defaultStatusColors.completed },
  { name: "Canceled", type: "canceled", color: defaultStatusColors.canceled },
] as const satisfies readonly Pick<Status, "name" | "type" | "color">[];

export const fallbackProjectKey = ProjectKey.parse("TASK");

export function defaultProjectKey(workspaceName: string): ProjectKey {
  return suggestTeamKey(workspaceName) ?? fallbackProjectKey;
}

export type ProjectRow = typeof project.$inferSelect;
export type StatusRow = typeof status.$inferSelect;

export function toProjectSnapshot(row: ProjectRow): ProjectSnapshot {
  return ProjectSnapshot.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
  });
}

export function toStatus(row: StatusRow): Status {
  return withTeamId(Status.parse(row));
}

const actorSummaryColumns = {
  id: actor.id,
  kind: actor.kind,
  handle: actor.handle,
  displayName: actor.displayName,
  ownerId: agent.ownerId,
  deactivatedAt: actor.deactivatedAt,
};

type ActorSummaryRow = {
  id: string;
  kind: string;
  handle: string;
  displayName: string;
  ownerId: string | null;
  deactivatedAt: Date | null;
};

export function toActorSummary(row: ActorSummaryRow): ActorSummary {
  return ActorSummary.parse({
    ...row,
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
  });
}

export function actorSummaries(db: Queryable) {
  return db
    .select(actorSummaryColumns)
    .from(actor)
    .leftJoin(agent, eq(agent.actorId, actor.id));
}

export function membersQuery(db: Queryable) {
  return db
    .select({
      ...actorSummaryColumns,
      role: projectMember.role,
      workspaceRole: sql<WorkspaceRoleWithOwner | null>`case when ${appUser.owner} then 'owner' else ${appUser.role} end`,
    })
    .from(projectMember)
    .innerJoin(actor, eq(actor.id, projectMember.actorId))
    .leftJoin(agent, eq(agent.actorId, actor.id))
    .leftJoin(appUser, eq(appUser.actorId, actor.id));
}

export function toProjectMember(
  row: ActorSummaryRow & { role: ProjectRole },
): ProjectMember {
  return ProjectMember.parse({ actor: toActorSummary(row), role: row.role });
}

export function memberKey(projectId: ProjectId, actorId: string): SQL {
  return and(
    eq(projectMember.projectId, projectId),
    eq(projectMember.actorId, actorId),
  ) as SQL;
}

export type TeamReader = Reader | { account: string | SQL; visits?: boolean };

export function accountOf(reader: TeamReader): string | SQL {
  return "account" in reader ? reader.account : reader.actor.id;
}

export function reachesEveryTeam(reader: TeamReader): SQL<boolean> | undefined {
  return "account" in reader || actsAsWorkspaceOwner(reader)
    ? holdsOwnerFlag(accountOf(reader))
    : undefined;
}

export async function visitsPublicTeams(
  db: Queryable,
  reader: Reader,
): Promise<boolean> {
  if (reader.authority !== "full" || reader.owner) return false;
  const [open] = await db
    .select({ id: project.id })
    .from(project)
    .where(and(activeProject(), eq(project.visibility, "public")))
    .limit(1);
  return open !== undefined;
}

export function readsTeam(
  reader: TeamReader,
  teamId: SQLWrapper,
  mode: "read" | "joined" = "read",
  held?: ProjectId[],
): SQL {
  const joined = memberships(reader, held);
  const reads = mode === "read";
  const owner = reads ? reachesEveryTeam(reader) : undefined;
  if (teamId === task.projectId) {
    const scope = or(
      sql`${project.id} in (${joined})`,
      reads && reader.visits ? eq(project.visibility, "public") : undefined,
    );
    return or(
      owner &&
        and(
          owner,
          sql`${teamId} <> all(array(select ${project.id} from ${project} where ${isNotNull(project.deletedAt)}))`,
        ),
      sql`${teamId} = any(array(select ${project.id} from ${project} where ${and(activeProject(), scope)}))`,
    ) as SQL;
  }
  return and(
    activeTeam(teamId),
    or(
      owner,
      sql`${teamId} in (${joined})`,
      reads && reader.visits
        ? teamId === project.id
          ? eq(project.visibility, "public")
          : sql`exists (select 1 from ${project} as open_team where open_team.id = ${teamId} and open_team.visibility = 'public')`
        : undefined,
    ),
  ) as SQL;
}

export function activeTeam(teamId: SQLWrapper): SQL {
  if (teamId === project.id) return activeProject();
  return sql`${teamId} in (select ${project.id} from ${project} where ${activeProject()})`;
}

function memberships(reader: TeamReader, held?: ProjectId[]): SQL {
  return sql`select ${projectMember.projectId} from ${projectMember} where ${and(eq(projectMember.actorId, accountOf(reader)), held && inArray(projectMember.projectId, held))}`;
}

export function reachesStoredPrivateTeam(
  reader: TeamReader,
  teamId: SQLWrapper,
  held?: ProjectId[],
): SQL {
  return or(
    reachesEveryTeam(reader),
    sql`${teamId} in (${memberships(reader, held)})`,
  ) as SQL;
}

export function joinsTeam(reader: Reader): SQL<boolean> {
  const asAdmin = actsAsWorkspaceAdmin(reader)
    ? holdsAdminRole(reader.actor.id)
    : undefined;
  return sql<boolean>`${and(activeProject(), or(eq(project.visibility, "public"), asAdmin))}`;
}

export type VisibleProject = {
  row: ProjectRow;
  myRole: ProjectRole | null;
  pullRequestStatuses: PullRequestStatuses;
};

export const pullRequestStatusesColumn =
  sql`(SELECT jsonb_object_agg(stages.stage, CASE WHEN chosen.project_id IS NULL THEN (SELECT usual.id FROM ${status} AS usual WHERE usual.project_id = project.id AND usual.type::text = stages.type ORDER BY usual.position, usual.id LIMIT 1) ELSE chosen.status_id END) FROM (VALUES ('draft', NULL), ('opened', 'started'), ('review', NULL), ('merged', 'completed')) AS stages(stage, type) LEFT JOIN ${teamPullRequestStatus} AS chosen ON chosen.project_id = project.id AND chosen.stage = stages.stage)`.mapWith(
    (value) => PullRequestStatuses.parse(value),
  );

export async function pullRequestRulesOf(db: Queryable, projectId: ProjectId) {
  const chosen = db
    .select({
      pullRequestStatuses: pullRequestStatusesColumn,
      mergedDefaultOnly: project.mergedDefaultOnly,
    })
    .from(project);
  return one(await chosen.where(eq(project.id, projectId)));
}

export async function savePullRequestStatuses(
  tx: Transaction,
  projectId: ProjectId,
  chosen: NonNullable<UpdateProject["pullRequestStatuses"]>,
): Promise<void> {
  const stages = Object.entries(chosen) as [
    PullRequestStage,
    StatusId | null,
  ][];
  if (stages.length === 0) return;
  await tx
    .insert(teamPullRequestStatus)
    .values(stages.map(([stage, statusId]) => ({ projectId, stage, statusId })))
    .onConflictDoUpdate({
      target: [teamPullRequestStatus.projectId, teamPullRequestStatus.stage],
      set: { statusId: sql`excluded.status_id` },
    });
}

export type ProjectRefusal = { problem: "not-found" | "forbidden" };

export type ProjectLookup = { found: VisibleProject } | ProjectRefusal;

export function managesTeam(reader: Reader) {
  const admin = actsAsWorkspaceAdmin(reader)
    ? holdsAdminRole(reader.actor.id)
    : undefined;
  const manages = or(
    reachesEveryTeam(reader),
    eq(projectMember.role, "admin"),
    admin && and(isNotNull(projectMember.actorId), admin),
  );
  return sql<boolean>`coalesce(${manages}, false)`;
}

export async function projectFor(
  db: Queryable,
  reader: Reader,
  where: SQL,
  need: "read" | "manage",
  held?: ProjectId[],
): Promise<ProjectLookup> {
  const [visible] = await db
    .select({
      row: project,
      myRole: projectMember.role,
      pullRequestStatuses: pullRequestStatusesColumn,
      reads: sql<boolean>`${readsTeam(reader, project.id, "read", held)}`,
      manages: managesTeam(reader),
      active: sql<boolean>`exists (select 1 from ${actor} where ${and(eq(actor.id, reader.actor.id), isNull(actor.deactivatedAt))})`,
    })
    .from(project)
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.projectId, project.id),
        eq(projectMember.actorId, reader.actor.id),
        held && inArray(projectMember.projectId, held),
      ),
    )
    .where(where);
  if (!visible?.reads || (need === "manage" && !visible.active))
    return { problem: "not-found" };
  if (need === "manage" && !visible.manages) return { problem: "forbidden" };
  const { row, myRole, pullRequestStatuses } = visible;
  return { found: { row, myRole, pullRequestStatuses } };
}

export async function joinedProjects(
  db: Queryable,
  actorId: string,
): Promise<JoinedProject[]> {
  const rows = await db
    .select({
      id: project.id,
      key: project.key,
      name: project.name,
      description: project.description,
      role: projectMember.role,
    })
    .from(projectMember)
    .innerJoin(project, eq(project.id, projectMember.projectId))
    .where(and(activeProject(), eq(projectMember.actorId, actorId)))
    .orderBy(asc(project.id));
  return rows.map((row) => JoinedProject.parse(row));
}

export function toProject({ row, ...shown }: VisibleProject): Project {
  return { ...toProjectSnapshot(row), visibility: row.visibility, ...shown };
}

export function statusesOf(db: Queryable, projectId: ProjectId) {
  return db
    .select()
    .from(status)
    .where(eq(status.projectId, projectId))
    .orderBy(asc(status.position), asc(status.id));
}

export function projectKeyIs(key: string): SQL {
  return inArray(
    project.id,
    sql`(select ${projectKey.projectId} from ${projectKey} where ${projectKey.key} = ${key})`,
  );
}

export async function reserveProjectKey(
  tx: Transaction,
  key: ProjectKey,
  projectId: ProjectId,
): Promise<boolean> {
  await tx.insert(projectKey).values({ key, projectId }).onConflictDoNothing();
  const holder = one(
    await tx
      .select({ projectId: projectKey.projectId })
      .from(projectKey)
      .where(eq(projectKey.key, key)),
  );
  return holder.projectId === projectId;
}

export async function createProject(
  tx: Transaction,
  by: EventActor,
  request: CreateProject,
  adminId: string,
): Promise<
  { project: Project; events: NewEvent[] } | { problem: "project-key-taken" }
> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT uuidv7() AS id`);
  const id = ProjectId.parse(one(rows).id);
  if (!(await reserveProjectKey(tx, request.key, id))) {
    return { problem: "project-key-taken" };
  }
  const row = one(
    await tx
      .insert(project)
      .values({ ...request, id })
      .returning(),
  );
  const snapshot = toProjectSnapshot(row);
  await tx
    .insert(projectMember)
    .values({ projectId: row.id, actorId: adminId, role: "admin" });
  const admin = one(await membersQuery(tx).where(memberKey(row.id, adminId)));
  const statuses = await tx
    .insert(status)
    .values(
      defaultStatuses.map((defaults, position) => ({
        ...defaults,
        projectId: row.id,
        position,
      })),
    )
    .returning();
  const subject = { type: "project" as const, id: row.id };
  return {
    project: toProject({
      row,
      myRole: "admin",
      ...(await pullRequestRulesOf(tx, row.id)),
    }),
    events: [
      newEvent(
        "project.created",
        by,
        subject,
        { object: snapshot },
        snapshot.id,
      ),
      newEvent(
        "project.member_added",
        by,
        subject,
        { object: toProjectMember(admin) },
        snapshot.id,
      ),
      ...statuses
        .toSorted((a, b) => a.position - b.position)
        .map((created) =>
          newEvent(
            "status.created",
            by,
            { type: "status", id: created.id },
            { object: toStatus(created) },
            snapshot.id,
          ),
        ),
    ],
  };
}
