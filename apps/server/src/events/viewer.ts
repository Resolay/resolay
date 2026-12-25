import { eq } from "drizzle-orm";
import { actsAsWorkspaceAdmin, actsAsWorkspaceOwner } from "../auth/scopes.ts";
import type { Queryable } from "../db/client.ts";
import {
  actor,
  appUser,
  projectMember,
  type webhookSubscription,
} from "../db/schema.ts";
import type { Caller } from "../http/caller.ts";
import type { MatchableSubscription, Viewer } from "./matching.ts";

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
    return { id, filter, resource, owner };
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
  return {
    ...viewer,
    isAdmin: viewer.isAdmin && actsAsWorkspaceAdmin(caller),
    isOwner: viewer.isOwner && actsAsWorkspaceOwner(caller),
  };
}
