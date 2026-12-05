import { Scope, type WorkspaceRole } from "@resolay/schema";

const heldBy: Record<Scope, Record<WorkspaceRole, boolean>> = {
  read: { admin: true, member: true },
  "tasks:write": { admin: true, member: true },
  "comments:write": { admin: true, member: true },
  "webhooks:manage": { admin: true, member: false },
  admin: { admin: true, member: false },
};

export function scopesOfRole(role: WorkspaceRole): ReadonlySet<Scope> {
  return new Set(Scope.options.filter((scope) => heldBy[scope][role]));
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
