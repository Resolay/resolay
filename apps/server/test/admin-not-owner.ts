import { expect } from "vitest";
import { send } from "./client.ts";
import { addUser, type Workspace } from "./fixtures.ts";

export async function storeAsAdminNotOwner(
  { app, admin }: Workspace,
  id: string,
): Promise<void> {
  const sent = await send(app, "PATCH", `/api/v1/users/${id}`, {
    as: admin,
    body: { workspaceRole: "admin" },
  });
  expect(sent.status).toBe(200);
}

export function adminWhoIsNotAnOwner(workspace: Workspace, handle: string) {
  return addUser(workspace, handle, "admin", undefined, false);
}
