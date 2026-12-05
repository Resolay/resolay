import type { Scope, WorkspaceRole } from "@resolay/schema";

const scopesByRole: Record<WorkspaceRole, ReadonlySet<Scope>> = {
  member: new Set(["read", "tasks:write", "comments:write"]),
  admin: new Set([
    "read",
    "tasks:write",
    "comments:write",
    "webhooks:manage",
    "admin",
  ]),
};

export function scopesOfRole(role: WorkspaceRole): ReadonlySet<Scope> {
  return scopesByRole[role];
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
