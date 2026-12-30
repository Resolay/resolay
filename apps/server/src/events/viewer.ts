import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { actsAsWorkspaceAdmin } from "../auth/scopes.ts";
import type { Queryable } from "../db/client.ts";
import {
  activeProject,
  actor,
  appUser,
  event,
  project,
  projectMember,
  type webhookSubscription,
} from "../db/schema.ts";
import type { Caller } from "../http/caller.ts";
import type { EventReader, MatchableSubscription, Viewer } from "./matching.ts";

const noTeams: ReadonlySet<string> = new Set();

function unjoined(
  publicTeams: ReadonlySet<string>,
  joined: ReadonlySet<string>,
): ReadonlySet<string> {
  if (publicTeams.size === 0) return noTeams;
  const open = new Set<string>();
  for (const id of publicTeams) {
    if (!joined.has(id)) open.add(id);
  }
  return open.size === 0 ? noTeams : open;
}

export async function publicTeamIds(
  db: Queryable,
): Promise<ReadonlySet<string>> {
  const rows = await db
    .select({ id: project.id })
    .from(project)
    .where(and(activeProject(), eq(project.visibility, "public")));
  return rows.length === 0 ? noTeams : new Set(rows.map((row) => row.id));
}

async function viewerFlags(db: Queryable, actorId: string) {
  const [found] = await db
    .select({
      role: appUser.role,
      kind: actor.kind,
      deactivatedAt: actor.deactivatedAt,
    })
    .from(actor)
    .leftJoin(appUser, eq(appUser.actorId, actor.id))
    .where(eq(actor.id, actorId));
  return {
    id: actorId,
    active: found !== undefined && found.deactivatedAt === null,
    isAdmin: found?.role === "admin",
    isAgent: found?.kind === "agent",
  };
}

export async function viewerOf(
  db: Queryable,
  actorId: string,
  publicTeams: ReadonlySet<string> = noTeams,
): Promise<Viewer> {
  const viewer = await viewerFlags(db, actorId);
  const memberships = await db
    .select({ projectId: projectMember.projectId })
    .from(projectMember)
    .innerJoin(project, eq(project.id, projectMember.projectId))
    .where(and(activeProject(), eq(projectMember.actorId, actorId)));
  const projectIds = new Set(memberships.map((row) => row.projectId));
  return {
    ...viewer,
    projectIds,
    publicProjectIds: viewer.isAgent
      ? noTeams
      : unjoined(publicTeams, projectIds),
  };
}

export async function matchableOf(
  db: Queryable,
  subscription: Pick<
    typeof webhookSubscription.$inferSelect,
    "id" | "ownerId" | "filter" | "resource" | "teamId"
  >,
  after: number,
): Promise<MatchableSubscription> {
  const { id, filter, resource, teamId } = subscription;
  if (resource === "legacy") {
    const owner = await viewerOf(db, subscription.ownerId);
    const projectIds = filter.projectIds.map((team) => team.toLowerCase());
    const previous = sql<string>`${event.data}->'previous'->>'role'`;
    const roles = owner.isAdmin
      ? await db
          .select({ seq: event.seq, previous })
          .from(event)
          .where(sql`seq > ${after} AND type = 'actor.updated'
            AND subject_id = ${owner.id} AND ${previous} IS NOT NULL`)
          .orderBy(event.seq)
      : [];
    return { id, filter: { ...filter, projectIds }, resource, owner, roles };
  }
  return teamId
    ? { id, filter, resource: "team", teamId }
    : { id, filter, resource: "workspace" };
}

export async function viewerOfCaller(
  db: Queryable,
  caller: Caller,
): Promise<EventReader> {
  const viewer = await viewerFlags(db, caller.actor.id);
  const isAdmin = viewer.isAdmin && actsAsWorkspaceAdmin(caller);
  const visits =
    caller.authority === "full" &&
    !viewer.isAgent &&
    (caller.credential.kind === "session" || isAdmin);
  const teams = await db
    .select({
      id: project.id,
      visibility: project.visibility,
      deletedAt: project.deletedAt,
      removalFinishedAt: project.removalFinishedAt,
      joined: isNotNull(projectMember.actorId).mapWith(Boolean),
    })
    .from(project)
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.projectId, project.id),
        eq(projectMember.actorId, viewer.id),
      ),
    )
    .where(
      or(
        isNotNull(project.deletedAt),
        isNotNull(projectMember.actorId),
        visits ? eq(project.visibility, "public") : undefined,
      ),
    );
  const reader: EventReader = {
    ...viewer,
    isAdmin,
    projectIds: new Set(),
    publicProjectIds: new Set(),
    hiddenProjectIds: [],
    deletedMemberships: [],
    deletedPublicProjectIds: [],
  };
  for (const team of teams) {
    if (team.deletedAt) reader.hiddenProjectIds.push(team.id);
    if (team.removalFinishedAt) continue;
    if (team.joined) {
      if (team.deletedAt) reader.deletedMemberships.push(team.id);
      else reader.projectIds.add(team.id);
    } else if (visits && team.visibility === "public") {
      if (team.deletedAt) reader.deletedPublicProjectIds.push(team.id);
      else reader.publicProjectIds.add(team.id);
    }
  }
  return reader;
}
