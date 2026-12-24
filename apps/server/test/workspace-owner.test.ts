import { afterAll, beforeAll, expect, test } from "vitest";
import { runAdminCommand as run } from "./admin-run.ts";
import { send } from "./client.ts";
import { createDatabase, type TestDatabase } from "./database.ts";
import {
  type FakeOidcProvider,
  startFakeOidcProvider,
} from "./fake-oidc-provider.ts";
import { addUser, invite, setUpWorkspace } from "./fixtures.ts";
import { signedInUser, ssoRoundTrip } from "./sso-round-trip.ts";

let idp: FakeOidcProvider;
beforeAll(async () => {
  idp = await startFakeOidcProvider("resolay");
});
afterAll(() => idp.close());

async function storedRoles({ pool }: TestDatabase) {
  const { rows } = await pool.query(
    "SELECT email, role, owner FROM app_user ORDER BY email",
  );
  return rows;
}

const root = { email: "root@example.com", role: "admin", owner: true };

test("setup stores the first person as an owner", async () => {
  const workspace = await setUpWorkspace();
  expect(await storedRoles(workspace)).toEqual([root]);
});

test("an accepted invite stores an admin as an owner and a member as none", async () => {
  const workspace = await setUpWorkspace();
  await addUser(workspace, "ada", "admin");
  await addUser(workspace, "mia");
  expect(await storedRoles(workspace)).toEqual([
    { email: "ada@example.com", role: "admin", owner: true },
    { email: "mia@example.com", role: "member", owner: false },
    root,
  ]);
});

test("single sign-on stores an invited admin as an owner and a newcomer as none", async () => {
  const workspace = await setUpWorkspace();
  const provider = await send(
    workspace.app,
    "POST",
    "/api/v1/admin/identity-providers",
    {
      as: workspace.admin,
      body: {
        preset: "generic-oidc",
        slug: "corp",
        displayName: "Corp",
        fields: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        jit: { enabled: true, allowedDomains: ["corp.example"] },
      },
    },
  );
  expect(provider.status).toBe(201);
  await invite(workspace, "ivy@example.com", "admin");
  for (const email of ["ivy@example.com", "new@corp.example"]) {
    idp.signInAs({ sub: email, email, email_verified: true });
    await signedInUser(workspace.app, await ssoRoundTrip(workspace.app));
  }
  expect(await storedRoles(workspace)).toEqual([
    { email: "ivy@example.com", role: "admin", owner: true },
    { email: "new@corp.example", role: "member", owner: false },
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

const ops = { email: "ops@example.com", role: "admin", owner: true };
const createOps = ["create", "--email", ops.email, "--handle", "ops"];

test("the shell stores the admin it creates as an owner, on an empty database and after setup", async () => {
  const empty = await createDatabase();
  await run(empty.url, createOps);
  expect(await storedRoles(empty)).toEqual([ops]);
  const workspace = await setUpWorkspace();
  await run(workspace.url, createOps);
  expect(await storedRoles(workspace)).toEqual([ops, root]);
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
