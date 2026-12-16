import type { LocalLogin, WorkspaceRole } from "@resolay/schema";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import type { Transaction } from "../db/client.ts";
import { appUser, identityProvider, userIdentity } from "../db/schema.ts";
import {
  defaultWorkspaceSettings,
  readWorkspace,
  updateWorkspaceSettings,
  type WorkspaceSettings,
} from "../db/workspace.ts";

export type LinkedIdentityRef = { id: string; providerId: string };

export type SignInPaths = {
  role: WorkspaceRole;
  hasPassword: boolean;
  identities: readonly LinkedIdentityRef[];
};

export function passwordSignInAllowed(
  role: WorkspaceRole,
  localLogin: LocalLogin,
): boolean {
  return localLogin === "all" || role === "admin";
}

export function canSignInWithout(
  paths: SignInPaths,
  localLogin: LocalLogin,
  removed: (identity: LinkedIdentityRef) => boolean,
): boolean {
  const passwordAccepted =
    paths.hasPassword && passwordSignInAllowed(paths.role, localLogin);
  return passwordAccepted || paths.identities.some((ref) => !removed(ref));
}

export async function localLoginOf(
  tx: Transaction,
  { forUpdate = false } = {},
): Promise<LocalLogin> {
  const workspace = await readWorkspace(tx, { forUpdate });
  return (workspace?.settings ?? defaultWorkspaceSettings).localLogin;
}

export function lockLocalLogin(tx: Transaction): Promise<LocalLogin> {
  return localLoginOf(tx, { forUpdate: true });
}

export async function applyLocalLogin(
  tx: Transaction,
  localLogin: LocalLogin,
): Promise<WorkspaceSettings | "sign-in-lockout"> {
  await lockLocalLogin(tx);
  if (!(await membersCanSignIn(tx, localLogin))) return "sign-in-lockout";
  return updateWorkspaceSettings(tx, { localLogin });
}

export async function membersCanSignIn(
  tx: Transaction,
  localLogin: LocalLogin,
  withoutProviderId?: string,
): Promise<boolean> {
  if (localLogin === "all") return true;
  const [enabled] = await tx
    .select({ id: identityProvider.id })
    .from(identityProvider)
    .where(
      and(
        eq(identityProvider.enabled, true),
        withoutProviderId === undefined
          ? undefined
          : ne(identityProvider.id, withoutProviderId),
      ),
    )
    .limit(1);
  return enabled !== undefined;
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
