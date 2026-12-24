import { eq } from "drizzle-orm";
import { actsAsWorkspaceAdmin, actsAsWorkspaceOwner } from "../auth/scopes.ts";
import type { Queryable } from "../db/client.ts";
import { actor, appUser, projectMember } from "../db/schema.ts";
import type { Caller } from "../http/caller.ts";
import type { Viewer } from "./matching.ts";

export async function viewerOf(
  db: Queryable,
  actorId: string,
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
    .where(eq(projectMember.actorId, actorId));
  return {
    id: actorId,
    active: found !== undefined && found.deactivatedAt === null,
    isAdmin: found?.role === "admin",
    isOwner: found?.owner === true,
    isAgent: found?.kind === "agent",
    projectIds: new Set(memberships.map((row) => row.projectId)),
  };
}

export async function viewerOfCaller(
  db: Queryable,
  caller: Caller,
): Promise<Viewer> {
  const viewer = await viewerOf(db, caller.actor.id);
  return {
    ...viewer,
    isAdmin: viewer.isAdmin && actsAsWorkspaceAdmin(caller),
    isOwner: viewer.isOwner && actsAsWorkspaceOwner(caller),
  };
}
