import { and, eq } from "drizzle-orm";
import { actsAsWorkspaceAdmin, actsAsWorkspaceOwner } from "../auth/scopes.ts";
import type { Queryable } from "../db/client.ts";
import {
  activeProject,
  actor,
  appUser,
  project,
  projectMember,
  type webhookSubscription,
} from "../db/schema.ts";
import type { Caller } from "../http/caller.ts";
import type { MatchableSubscription, Viewer } from "./matching.ts";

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

export async function viewerOf(
  db: Queryable,
  actorId: string,
  publicTeams: ReadonlySet<string> = noTeams,
): Promise<Viewer> {
  const [found] = await db
    .select({
      role: appUser.role,
      owner: appUser.owner,
      kind: actor.kind,
      deactivatedAt: actor.deactivatedAt,
    })
    .from(actor)
    .leftJoin(appUser, eq(appUser.actorId, actor.id))
    .where(eq(actor.id, actorId));
  const memberships = await db
    .select({ projectId: projectMember.projectId })
    .from(projectMember)
    .innerJoin(project, eq(project.id, projectMember.projectId))
    .where(and(activeProject(), eq(projectMember.actorId, actorId)));
  const projectIds = new Set(memberships.map((row) => row.projectId));
  const isOwner = found?.owner === true;
  const isAgent = found?.kind === "agent";
  return {
    id: actorId,
    active: found !== undefined && found.deactivatedAt === null,
    isAdmin: found?.role === "admin",
    isOwner,
    isAgent,
    projectIds,
    publicProjectIds:
      isOwner || isAgent ? noTeams : unjoined(publicTeams, projectIds),
  };
}

export async function matchableOf(
  db: Queryable,
  subscription: Pick<
    typeof webhookSubscription.$inferSelect,
    "id" | "ownerId" | "filter" | "resource" | "teamId"
  >,
): Promise<MatchableSubscription> {
  const { id, filter, resource, teamId } = subscription;
  if (resource === "legacy") {
    const owner = await viewerOf(db, subscription.ownerId);
    const projectIds = filter.projectIds.map((team) => team.toLowerCase());
    return { id, filter: { ...filter, projectIds }, resource, owner };
  }
  return teamId
    ? { id, filter, resource: "team", teamId }
    : { id, filter, resource: "workspace" };
}

export async function viewerOfCaller(
  db: Queryable,
  caller: Caller,
): Promise<Viewer> {
  const viewer = await viewerOf(db, caller.actor.id);
  const isAdmin = viewer.isAdmin && actsAsWorkspaceAdmin(caller);
  const isOwner = viewer.isOwner && actsAsWorkspaceOwner(caller);
  const visits =
    caller.authority === "full" &&
    !isOwner &&
    !viewer.isAgent &&
    (caller.credential.kind === "session" || isAdmin);
  return {
    ...viewer,
    isAdmin,
    isOwner,
    publicProjectIds: visits
      ? unjoined(await publicTeamIds(db), viewer.projectIds)
      : noTeams,
  };
}
