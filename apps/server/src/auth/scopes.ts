import { type Actor, Scope, type WorkspaceRole } from "@resolay/schema";

export type ScopeHolder = WorkspaceRole | "agent";

const heldBy: Record<Scope, Record<ScopeHolder, boolean>> = {
  read: { admin: true, member: true, agent: true },
  "tasks:write": { admin: true, member: true, agent: true },
  "comments:write": { admin: true, member: true, agent: true },
  "webhooks:manage": { admin: true, member: false, agent: false },
  admin: { admin: true, member: false, agent: false },
};

export function holderOf(actor: Actor): ScopeHolder {
  return actor.kind === "agent" ? "agent" : actor.role;
}

export function scopesHeldBy(holder: ScopeHolder): ReadonlySet<Scope> {
  return new Set(Scope.options.filter((scope) => heldBy[scope][holder]));
}

export function isWorkspaceAdmin(actor: Actor): boolean {
  return holderOf(actor) === "admin";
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
