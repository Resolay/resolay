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
  Status,
  suggestTeamKey,
  withTeamId,
} from "@resolay/schema";
import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { actsAsWorkspaceAdmin, type Reader } from "../auth/scopes.ts";
import { type EventActor, type NewEvent, newEvent } from "../events/log.ts";
import { one, type Queryable, type Transaction } from "./client.ts";
import {
  actor,
  agent,
  project,
  projectKey,
  projectMember,
  status,
} from "./schema.ts";
import { holdsAdminRole } from "./users.ts";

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
    .select({ ...actorSummaryColumns, role: projectMember.role })
    .from(projectMember)
    .innerJoin(actor, eq(actor.id, projectMember.actorId))
    .leftJoin(agent, eq(agent.actorId, actor.id));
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

export type ProjectAccess = "none" | "read" | "manage";

export function reachesEveryTeam(reader: Reader): SQL<boolean> | undefined {
  return actsAsWorkspaceAdmin(reader)
    ? holdsAdminRole(reader.actor.id)
    : undefined;
}

function projectAccess(
  projectRole: ProjectRole | null,
  reachesEvery: boolean,
): ProjectAccess {
  if (projectRole === "admin" || reachesEvery) return "manage";
  return projectRole === null ? "none" : "read";
}

export type VisibleProject = {
  row: ProjectRow;
  myRole: ProjectRole | null;
};

export type ProjectRefusal = { problem: "not-found" | "forbidden" };

export type ProjectLookup = { found: VisibleProject } | ProjectRefusal;

export async function projectFor(
  db: Queryable,
  reader: Reader,
  where: SQL,
  need: "read" | "manage",
  options: { lock?: boolean } = {},
): Promise<ProjectLookup> {
  const query = db
    .select({
      row: project,
      myRole: projectMember.role,
      reachesEvery: reachesEveryTeam(reader) ?? sql<boolean>`false`,
    })
    .from(project)
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.projectId, project.id),
        eq(projectMember.actorId, reader.actor.id),
      ),
    )
    .where(where);
  const [visible] = options.lock
    ? await query.for("no key update", { of: project })
    : await query;
  const access = visible
    ? projectAccess(visible.myRole, visible.reachesEvery)
    : ("none" as const);
  if (!visible || access === "none") return { problem: "not-found" };
  if (need === "manage" && access !== "manage") return { problem: "forbidden" };
  return { found: { row: visible.row, myRole: visible.myRole } };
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
      role: projectMember.role,
    })
    .from(projectMember)
    .innerJoin(project, eq(project.id, projectMember.projectId))
    .where(eq(projectMember.actorId, actorId))
    .orderBy(asc(project.id));
  return rows.map((row) => JoinedProject.parse(row));
}

export function toProject({ row, myRole }: VisibleProject): Project {
  return { ...toProjectSnapshot(row), visibility: row.visibility, myRole };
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
    project: toProject({ row, myRole: "admin" }),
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
