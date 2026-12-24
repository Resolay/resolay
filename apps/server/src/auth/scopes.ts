import type { Actor, Scope, ScopeHolder } from "@resolay/schema";

export function holderOf(actor: Actor): ScopeHolder {
  return actor.kind === "agent" ? "agent" : actor.role;
}

export function isWorkspaceAdmin(actor: Actor): boolean {
  return holderOf(actor) === "admin";
}

export type WorkspaceAuthority = "full" | "mcp" | "member";

export type Reader = { actor: Actor; authority: WorkspaceAuthority };

export function actsAsWorkspaceAdmin({ actor, authority }: Reader): boolean {
  return authority === "full" && isWorkspaceAdmin(actor);
}

function canManageEveryWebhook({
  actor,
  scopes,
}: {
  actor: Actor;
  scopes: ReadonlySet<Scope>;
}): boolean {
  return isWorkspaceAdmin(actor) && scopes.has("webhooks:manage");
}

export { canManageEveryWebhook as canManageWorkspace };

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
