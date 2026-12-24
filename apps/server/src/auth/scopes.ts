import type { Actor, Scope, ScopeHolder } from "@resolay/schema";

export function holderOf(actor: Actor): ScopeHolder {
  return actor.kind === "agent" ? "agent" : actor.role;
}

export function isWorkspaceAdmin(actor: Actor): boolean {
  return holderOf(actor) === "admin";
}

export type WorkspaceAuthority = "full" | "mcp";

export function canManageWorkspace({
  actor,
  authority,
}: {
  actor: Actor;
  authority: WorkspaceAuthority;
}): boolean {
  return authority === "full" && isWorkspaceAdmin(actor);
}

export function hasAdminScope({
  actor,
  scopes,
}: {
  actor: Actor;
  scopes: ReadonlySet<Scope>;
}): boolean {
  return scopes.has("admin") && isWorkspaceAdmin(actor);
}

export type ScopeGrant =
  | { granted: true; scopes: Scope[] }
  | { granted: false; missing: Scope[] };

export function grantScopes(
  held: ReadonlySet<Scope>,
  requested: readonly Scope[],
): ScopeGrant {
  const unique = [...new Set(requested)];
  const missing = unique.filter((scope) => !held.has(scope));
  return missing.length === 0
    ? { granted: true, scopes: unique }
    : { granted: false, missing };
}
