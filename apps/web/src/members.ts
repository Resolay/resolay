import type {
  Invite,
  ListedUser,
  User,
  WorkspaceRoleWithOwner,
} from "@resolay/schema";

export type Lock = null | "break-glass" | "self" | "owner";

export type MemberRow =
  | {
      kind: "person";
      user: ListedUser;
      status: "active" | "suspended";
      lock: Lock;
    }
  | { kind: "invite"; invite: Invite; status: "pending" };

export type MemberStatus = MemberRow["status"];

export const statusLabels: Record<MemberStatus, string> = {
  active: "Active",
  suspended: "Suspended",
  pending: "Pending invite",
};

export const roleLabels: Record<WorkspaceRoleWithOwner, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

type Me = Pick<User, "id" | "workspaceRole">;

function lockOf(user: User, me: Me): Lock {
  if (user.breakGlass) return "break-glass";
  if (user.id === me.id) return "self";
  if (user.workspaceRole === "owner" && me.workspaceRole !== "owner")
    return "owner";
  return null;
}

export function memberRowsOf(
  users: readonly ListedUser[],
  invites: readonly Invite[],
  me: Me,
): MemberRow[] {
  return [
    ...users.map(
      (user): MemberRow => ({
        kind: "person",
        user,
        status: user.deactivatedAt === null ? "active" : "suspended",
        lock: lockOf(user, me),
      }),
    ),
    ...invites.map(
      (invite): MemberRow => ({ kind: "invite", invite, status: "pending" }),
    ),
  ];
}

export function nameOf(row: MemberRow): string {
  return row.kind === "person" ? row.user.displayName : row.invite.email;
}

export function roleOf(row: MemberRow): WorkspaceRoleWithOwner {
  return row.kind === "person" ? row.user.workspaceRole : row.invite.role;
}

export type MemberFilter = {
  query: string;
  role: WorkspaceRoleWithOwner | "any";
  status: MemberStatus | "any";
};

export const everyMember: MemberFilter = {
  query: "",
  role: "any",
  status: "any",
};

function searchedTextOf(row: MemberRow): string[] {
  return row.kind === "person"
    ? [row.user.displayName, `@${row.user.handle}`, row.user.email]
    : [row.invite.email];
}

export function filterMembers(
  rows: readonly MemberRow[],
  filter: MemberFilter,
): MemberRow[] {
  const query = filter.query.trim().toLowerCase();
  return rows.filter(
    (row) =>
      (filter.role === "any" || roleOf(row) === filter.role) &&
      (filter.status === "any" || row.status === filter.status) &&
      searchedTextOf(row).some((text) => text.toLowerCase().includes(query)),
  );
}

export type MemberAction =
  | { kind: "change-role"; user: User }
  | { kind: "suspend"; user: User }
  | { kind: "unsuspend"; user: User }
  | { kind: "reset-two-factor"; user: User }
  | { kind: "revoke"; invite: Invite };

export const actionLabels: Record<MemberAction["kind"], string> = {
  "change-role": "Change role…",
  suspend: "Suspend user…",
  unsuspend: "Unsuspend user…",
  "reset-two-factor": "Reset two-factor authentication…",
  revoke: "Revoke invite",
};

export function actionsOf(row: MemberRow): MemberAction[] {
  if (row.kind === "invite") return [{ kind: "revoke", invite: row.invite }];
  if (row.lock !== null) return [];
  const { user } = row;
  return [
    { kind: "change-role", user },
    { kind: row.status === "active" ? "suspend" : "unsuspend", user },
    ...(user.totpEnabled ? [{ kind: "reset-two-factor", user } as const] : []),
  ];
}

export function withoutTwoFactor(
  user: ListedUser,
  resetId: string,
): ListedUser {
  return user.id === resetId ? { ...user, totpEnabled: false } : user;
}
