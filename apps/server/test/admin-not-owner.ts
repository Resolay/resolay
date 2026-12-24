import type * as Users from "../src/db/users.ts";

const notOwners = new Set<string>();

export function readAsAdminNotOwner(...ids: string[]): void {
  for (const id of ids) notOwners.add(id);
}

export function withoutOwnerFlag(users: typeof Users): typeof Users {
  return {
    ...users,
    findUserRow: async (db, id) => {
      const row = await users.findUserRow(db, id);
      return row && notOwners.has(id) ? { ...row, owner: false } : row;
    },
  };
}
