import { addUser, type Workspace } from "./fixtures.ts";

export async function storeAsAdminNotOwner(
  { pool }: Workspace,
  id: string,
): Promise<void> {
  for (const change of ["DROP EXPRESSION IF EXISTS", "SET DEFAULT false"]) {
    await pool.query(`ALTER TABLE app_user ALTER COLUMN owner ${change}`);
  }
  await pool.query(
    "UPDATE app_user SET role = 'admin', owner = false WHERE actor_id = $1",
    [id],
  );
}

export async function adminWhoIsNotAnOwner(
  workspace: Workspace,
  handle: string,
) {
  const admin = await addUser(workspace, handle, "admin");
  await storeAsAdminNotOwner(workspace, admin.id);
  return admin;
}
