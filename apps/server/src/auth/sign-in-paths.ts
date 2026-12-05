import type { LocalLogin, WorkspaceRole } from "@resolay/schema";
import { asc, inArray } from "drizzle-orm";
import type { Transaction } from "../db/client.ts";
import { appUser, userIdentity } from "../db/schema.ts";
import { defaultWorkspaceSettings, readWorkspace } from "../db/workspace.ts";

export type LinkedIdentityRef = { id: string; providerId: string };

export type SignInPaths = {
  role: WorkspaceRole;
  hasPassword: boolean;
  identities: readonly LinkedIdentityRef[];
};

export function canSignInWithout(
  paths: SignInPaths,
  localLogin: LocalLogin,
  removed: (identity: LinkedIdentityRef) => boolean,
): boolean {
  const passwordAccepted =
    paths.hasPassword && (localLogin === "all" || paths.role === "admin");
  return passwordAccepted || paths.identities.some((ref) => !removed(ref));
}

export async function localLoginOf(tx: Transaction): Promise<LocalLogin> {
  const workspace = await readWorkspace(tx);
  return (workspace?.settings ?? defaultWorkspaceSettings).localLogin;
}

export async function lockSignInPaths(
  tx: Transaction,
  userIds: readonly string[],
): Promise<Map<string, SignInPaths>> {
  if (userIds.length === 0) return new Map();
  const accounts = await tx
    .select({
      id: appUser.actorId,
      role: appUser.role,
      passwordHash: appUser.passwordHash,
    })
    .from(appUser)
    .where(inArray(appUser.actorId, [...userIds]))
    .orderBy(asc(appUser.actorId))
    .for("update");
  const identities = await tx
    .select({
      id: userIdentity.id,
      userId: userIdentity.userId,
      providerId: userIdentity.providerId,
    })
    .from(userIdentity)
    .where(inArray(userIdentity.userId, [...userIds]));
  return new Map(
    accounts.map((account) => [
      account.id,
      {
        role: account.role,
        hasPassword: account.passwordHash !== null,
        identities: identities.filter(
          (identity) => identity.userId === account.id,
        ),
      },
    ]),
  );
}
