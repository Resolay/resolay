import { User, type WorkspaceRoleWithOwner } from "@resolay/schema";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { holdCallerRole } from "../src/db/locks.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { runAdminCommand as run } from "./admin-run.ts";
import { type Credentials, send } from "./client.ts";
import type { TestDatabase } from "./database.ts";
import {
  addAgent,
  addUser,
  createProject,
  invite,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { refused } from "./task-fixtures.ts";

async function storedRoles({ pool }: TestDatabase) {
  const { rows } = await pool.query(
    "SELECT email, role, owner FROM app_user ORDER BY email",
  );
  return rows;
}

const root = { email: "root@example.com", role: "admin", owner: true };

const stored = {
  owner: { role: "admin", owner: true },
  admin: { role: "admin", owner: false },
  member: { role: "member", owner: false },
};

function change(
  { app }: Workspace,
  as: Credentials,
  id: string,
  body: unknown,
) {
  return send(app, "PATCH", `/api/v1/users/${id}`, { as, body });
}

async function me({ app }: Workspace, as: Credentials) {
  return User.parse((await send(app, "GET", "/api/v1/me", { as })).body);
}

test("setup stores the first person as an owner, and an accepted invite stores an admin and a member as no owner", async () => {
  const workspace = await setUpWorkspace();
  expect(await storedRoles(workspace)).toEqual([root]);
  expect(await me(workspace, workspace.admin)).toMatchObject({
    role: "admin",
    workspaceRole: "owner",
  });
  const token = await invite(workspace, "ada@example.com", "admin");
  const accepted = await send(
    workspace.app,
    "POST",
    "/api/v1/auth/invite/accept",
    {
      body: {
        token,
        handle: "ada",
        displayName: "Ada",
        password: "a long enough password",
      },
    },
  );
  expect(accepted.body).toMatchObject({
    role: "admin",
    workspaceRole: "admin",
  });
  await addUser(workspace, "mia");
  expect(await storedRoles(workspace)).toEqual([
    { email: "ada@example.com", ...stored.admin },
    { email: "mia@example.com", ...stored.member },
    root,
  ]);
});

test.each<
  [
    from: WorkspaceRoleWithOwner,
    body: object,
    to: WorkspaceRoleWithOwner,
    previous: object,
  ]
>([
  ["member", { role: "admin" }, "admin", { role: "member" }],
  ["member", { workspaceRole: "admin" }, "admin", { role: "member" }],
  ["member", { workspaceRole: "owner" }, "owner", { role: "member" }],
  ["admin", { role: "admin" }, "admin", {}],
  ["admin", { workspaceRole: "owner" }, "owner", {}],
  ["admin", { role: "member" }, "member", { role: "admin" }],
  ["owner", { role: "admin" }, "owner", {}],
  ["owner", { workspaceRole: "admin" }, "admin", {}],
  ["owner", { role: "member" }, "member", { role: "admin" }],
  ["owner", { workspaceRole: "member" }, "member", { role: "admin" }],
])(
  "an owner's change of a workspace %s with %o stores a workspace %s, answers it, and writes it into the event",
  async (from, body, to, previous) => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    if (from !== "member") {
      await workspace.pool.query(
        "UPDATE app_user SET role = 'admin', owner = $2 WHERE actor_id = $1",
        [mia.id, from === "owner"],
      );
    }

    const changed = await change(workspace, workspace.admin, mia.id, body);

    expect(changed.status, changed.text).toBe(200);
    expect(changed.body).toMatchObject({
      role: stored[to].role,
      workspaceRole: to,
    });
    expect(await storedRoles(workspace)).toEqual([
      { email: "mia@example.com", ...stored[to] },
      root,
    ]);
    const events = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=actor.updated",
      { as: workspace.admin },
    );
    expect((events.body as { data: unknown[] }).data.map(dataOf)).toEqual(
      from === to
        ? []
        : [
            {
              object: expect.objectContaining({ workspaceRole: to }),
              previous: { ...previous, workspaceRole: from },
            },
          ],
    );
  },
);

function dataOf(event: unknown) {
  return (event as { data: unknown }).data;
}

test("a change that names role and workspaceRole together answers 400 and stores nothing", async () => {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  const sent = await change(workspace, workspace.admin, mia.id, {
    role: "admin",
    workspaceRole: "owner",
  });
  refused(sent, "validation");
  expect(await storedRoles(workspace)).toEqual([
    { email: "mia@example.com", ...stored.member },
    root,
  ]);
});

test("an admin who is not an owner makes a member an admin and back, with a session and with a key that holds admin, and makes nobody an owner", async () => {
  const workspace = await setUpWorkspace();
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const mia = await addUser(workspace, "mia");
  const key = await personalToken(workspace, ada.credentials, ["admin"]);
  for (const as of [ada.credentials, key]) {
    for (const body of [{ role: "admin" }, { workspaceRole: "admin" }]) {
      const promoted = await change(workspace, as, mia.id, body);
      expect(promoted.body).toMatchObject({ workspaceRole: "admin" });
      const demoted = await change(workspace, as, mia.id, { role: "member" });
      expect(demoted.body).toMatchObject({ workspaceRole: "member" });
    }
    for (const id of [mia.id, ada.id]) {
      refused(
        await change(workspace, as, id, { workspaceRole: "owner" }),
        "workspace-owner-required",
      );
    }
  }
  expect(await storedRoles(workspace)).toEqual([
    { email: "ada@example.com", ...stored.admin },
    { email: "mia@example.com", ...stored.member },
    root,
  ]);
});

test("an owner cannot make themselves an admin, and no API change takes the flag from the break-glass admin", async () => {
  const workspace = await setUpWorkspace();
  const ada = await addUser(workspace, "ada", "admin");
  refused(
    await change(workspace, ada.credentials, ada.id, {
      workspaceRole: "admin",
    }),
    "forbidden",
  );
  refused(
    await change(workspace, ada.credentials, await rootId(workspace), {
      workspaceRole: "admin",
    }),
    "break-glass-protected",
  );
  expect(await storedRoles(workspace)).toEqual([
    { email: "ada@example.com", ...stored.owner },
    root,
  ]);
});

async function rootId(workspace: Workspace) {
  return (await me(workspace, workspace.admin)).id;
}

test("a break-glass transfer in the shell stores a member and an admin who is not an owner as an owner", async () => {
  const workspace = await setUpWorkspace();
  await addUser(workspace, "mia");
  await adminWhoIsNotAnOwner(workspace, "noa");
  for (const email of ["mia@example.com", "noa@example.com"]) {
    await workspace.pool.query(
      "UPDATE app_user SET password_hash = 'hash' WHERE email = $1",
      [email],
    );
    await run(workspace.url, ["transfer-break-glass", "--to", email]);
  }
  expect(await storedRoles(workspace)).toEqual([
    { email: "mia@example.com", ...stored.owner },
    { email: "noa@example.com", ...stored.owner },
    root,
  ]);
});

test("the sign-in link command says that its admin is not an owner, and says nothing of the kind for an owner", async () => {
  const workspace = await setUpWorkspace();
  await adminWhoIsNotAnOwner(workspace, "noa");
  const notOwner = "noa@example.com is an admin and not a workspace owner.";
  expect(
    await run(workspace.url, ["break-glass", "--email", "noa@example.com"]),
  ).toContain(notOwner);
  expect(
    await run(workspace.url, ["break-glass", "--email", "root@example.com"]),
  ).not.toContain("not a workspace owner");
});

test("the member list of a Team answers the workspace role of each person, and null for an agent", async () => {
  const workspace = await setUpWorkspace();
  const noa = await adminWhoIsNotAnOwner(workspace, "noa");
  const mia = await addUser(workspace, "mia");
  const bot = await addAgent(workspace, "bot");
  const { key } = await createProject(workspace, workspace.admin, "TEAM");
  for (const { id } of [noa, mia, bot]) await setMember(workspace, key, id);
  const listed = await send(
    workspace.app,
    "GET",
    `/api/v1/teams/${key}/members`,
    { as: workspace.admin },
  );
  const { data } = listed.body as {
    data: { actor: { handle: string }; workspaceRole: string | null }[];
  };
  expect(
    Object.fromEntries(
      data.map(({ actor, workspaceRole }) => [actor.handle, workspaceRole]),
    ),
  ).toEqual({ root: "owner", noa: "admin", mia: "member", bot: null });
});

test("a caller whose role is held keeps the owner flag only while it is stored", async () => {
  const workspace = await setUpWorkspace();
  const db = database(workspace.pool);
  const ada = await addUser(workspace, "ada", "admin");
  const actor = await me(workspace, ada.credentials);
  const held = () =>
    db.transaction((tx) =>
      holdCallerRole(tx, { actor, owner: true, authority: "full" }),
    );
  expect(await held()).toMatchObject({ owner: true, authority: "full" });
  await change(workspace, workspace.admin, ada.id, { workspaceRole: "admin" });
  expect(await held()).toMatchObject({ owner: false, authority: "full" });
  await change(workspace, workspace.admin, ada.id, { role: "member" });
  expect(await held()).toMatchObject({ owner: false, authority: "member" });
});
