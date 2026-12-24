import { expect, test } from "vitest";
import { runAdminCommand as run } from "./admin-run.ts";
import { send } from "./client.ts";
import type { TestDatabase } from "./database.ts";
import { addUser, setUpWorkspace } from "./fixtures.ts";

async function storedRoles({ pool }: TestDatabase) {
  const { rows } = await pool.query(
    "SELECT email, role, owner FROM app_user ORDER BY email",
  );
  return rows;
}

const root = { email: "root@example.com", role: "admin", owner: true };

test("setup stores the first person as an owner, and an accepted invite stores an admin as an owner and a member as none", async () => {
  const workspace = await setUpWorkspace();
  expect(await storedRoles(workspace)).toEqual([root]);
  await addUser(workspace, "ada", "admin");
  await addUser(workspace, "mia");
  expect(await storedRoles(workspace)).toEqual([
    { email: "ada@example.com", role: "admin", owner: true },
    { email: "mia@example.com", role: "member", owner: false },
    root,
  ]);
});

test("a role change stores a new admin as an owner and a new member as none", async () => {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  const noa = await addUser(workspace, "noa", "admin");
  for (const [id, role] of [
    [mia.id, "admin"],
    [noa.id, "member"],
  ]) {
    const changed = await send(workspace.app, "PATCH", `/api/v1/users/${id}`, {
      as: workspace.admin,
      body: { role },
    });
    expect(changed.status).toBe(200);
  }
  expect(await storedRoles(workspace)).toEqual([
    { email: "mia@example.com", role: "admin", owner: true },
    { email: "noa@example.com", role: "member", owner: false },
    root,
  ]);
});

test("a break-glass transfer in the shell stores the member it promotes as an owner", async () => {
  const workspace = await setUpWorkspace();
  await addUser(workspace, "mia");
  await run(workspace.url, ["transfer-break-glass", "--to", "mia@example.com"]);
  expect(await storedRoles(workspace)).toEqual([
    { email: "mia@example.com", role: "admin", owner: true },
    root,
  ]);
});
