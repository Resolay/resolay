import type { Actor, Scope, ScopeHolder } from "@resolay/schema";

export function holderOf(actor: Actor): ScopeHolder {
  return actor.kind === "agent" ? "agent" : actor.role;
}

export function isWorkspaceAdmin(actor: Actor): boolean {
  return holderOf(actor) === "admin";
}

export type WorkspaceAuthority = "full" | "mcp" | "member";

export type Reader = {
  actor: Actor;
  owner: boolean;
  authority: WorkspaceAuthority;
  visits?: boolean;
  credential?: { kind: string };
};

export function actsAsWorkspaceAdmin({ actor, authority }: Reader): boolean {
  return authority === "full" && isWorkspaceAdmin(actor);
}

export function actsAsWorkspaceOwner({ owner, authority }: Reader): boolean {
  return authority === "full" && owner;
}

export function narrowed<Caller extends Reader>(
  caller: Caller,
  account: { role: string; owner: boolean } | null | undefined,
): Caller {
  const owner = caller.owner && account?.owner === true;
  if (!actsAsWorkspaceAdmin(caller) || account?.role === "admin")
    return { ...caller, owner };
  const visits = caller.visits && caller.credential?.kind === "session";
  return { ...caller, owner, authority: "member", visits };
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
