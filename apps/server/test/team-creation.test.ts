import {
  AuditEntry,
  type ProblemSlug,
  page,
  type TeamCreation,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { updateWorkspaceSettings } from "../src/db/workspace.ts";
import { type Credentials, type Sent, send } from "./client.ts";
import { requestDuringChange, waitersOnLocks } from "./during-lock.ts";
import {
  addUser,
  adminId,
  personalToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { refused } from "./task-fixtures.ts";

const restricted: ProblemSlug = "team-creation-restricted";

function change({ app, admin }: Workspace, body: Record<string, unknown>) {
  return send(app, "PATCH", "/api/v1/workspace", { as: admin, body });
}

async function choose(workspace: Workspace, teamCreation: TeamCreation) {
  const sent = await change(workspace, { teamCreation });
  expect([sent.status, sent.body]).toMatchObject([200, { teamCreation }]);
}

function create(
  { app }: Workspace,
  as: Credentials,
  key: string,
  path = "teams",
) {
  return send(app, "POST", `/api/v1/${path}`, {
    as,
    body: { name: `Team ${key}`, key },
  });
}

async function teamKeys({ pool }: Workspace): Promise<string[]> {
  const { rows } = await pool.query<{ key: string }>("SELECT key FROM project");
  return rows.map(({ key }) => key);
}

test.each<[TeamCreation, number]>([
  ["everyone", 201],
  ["admins", 403],
])(
  "with team creation set to %s, a member and a token without admin get %i on both create routes, and an admin and a token with admin create teams",
  async (teamCreation, limited) => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const mia = await addUser(workspace, "mia");
    const ada = await addUser(workspace, "ada", "admin");
    const callers: [Credentials, number][] = [
      [mia.credentials, limited],
      [
        await personalToken(workspace, mia.credentials, ["tasks:write"]),
        limited,
      ],
      [await personalToken(workspace, admin, ["read", "tasks:write"]), limited],
      [admin, 201],
      [ada.credentials, 201],
      [await personalToken(workspace, admin, ["tasks:write", "admin"]), 201],
    ];
    await choose(workspace, teamCreation);
    for (const [index, [as, status]] of callers.entries()) {
      for (const path of ["teams", "projects"]) {
        const key = `${path === "teams" ? "TM" : "PR"}${index}`;
        const sent = await create(workspace, as, key, path);
        expect(sent.status, key).toBe(status);
        if (status === 403) refused(sent, restricted);
        expect((await teamKeys(workspace)).includes(key), key).toBe(
          status === 201,
        );
      }
    }
  },
);

test("settings stored without a choice let everyone create teams", async () => {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  await workspace.pool.query(
    `UPDATE workspace SET settings = '{"eventRetentionDays": 30}'`,
  );
  const read = await send(workspace.app, "GET", "/api/v1/workspace", {
    as: mia.credentials,
  });
  expect(read.body).toMatchObject({
    eventRetentionDays: 30,
    teamCreation: "everyone",
  });
  expect((await create(workspace, mia.credentials, "GAR")).status).toBe(201);
});

test("a stored value this version does not know lets only admins create teams, and the other settings stay readable", async () => {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  await workspace.pool.query(
    `UPDATE workspace SET settings = '{"eventRetentionDays": 30, "teamCreation": "owners"}'`,
  );
  const read = await send(workspace.app, "GET", "/api/v1/workspace", {
    as: mia.credentials,
  });
  expect([read.status, read.body]).toMatchObject([
    200,
    { eventRetentionDays: 30, teamCreation: "admins" },
  ]);
  refused(await create(workspace, mia.credentials, "GAR"), restricted);
  expect((await create(workspace, workspace.admin, "OPS")).status).toBe(201);
});

test("a change of another setting keeps who can create teams, and an unknown value is refused", async () => {
  const workspace = await setUpWorkspace();
  await choose(workspace, "admins");
  const kept = await change(workspace, { eventRetentionDays: 30 });
  expect(kept.body).toMatchObject({
    eventRetentionDays: 30,
    teamCreation: "admins",
  });
  const unknown = await change(workspace, { teamCreation: "owners" });
  expect(refused(unknown, "validation").errors).toMatchObject([
    { in: "body", pointer: "/teamCreation" },
  ]);
});

test("each change of who can create teams is one audit entry with the values before and after, and saving the same value records nothing", async () => {
  const workspace = await setUpWorkspace();
  for (const value of ["everyone", "admins", "admins", "everyone"] as const) {
    await choose(workspace, value);
  }
  const sent = await send(
    workspace.app,
    "GET",
    "/api/v1/audit-entries?type=teamCreationChange",
    { as: workspace.admin },
  );
  const actor = await adminId(workspace);
  expect(
    page(AuditEntry)
      .parse(sent.body)
      .data.map((entry) => [entry.actor?.id, entry.metadata]),
  ).toEqual([
    [actor, { from: "admins", to: "everyone", outcome: "success" }],
    [actor, { from: "everyone", to: "admins", outcome: "success" }],
  ]);
});

test("a member's request that arrives while the setting changes to admins waits for the change and creates no team", async () => {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  const sent = await requestDuringChange(workspace, {
    lock: (tx) => updateWorkspaceSettings(tx, { teamCreation: "admins" }),
    request: () => create(workspace, mia.credentials, "GAR"),
  });
  refused(sent, restricted);
  expect(await teamKeys(workspace)).not.toContain("GAR");
});

test("a member's request that has read the setting creates its team before a change to admins, which waits for it", async () => {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  let changed: Promise<Sent> | undefined;
  const created = await requestDuringChange(workspace, {
    lock: (tx) => tx.execute(sql`SELECT FROM event_log_head FOR UPDATE`),
    request: () => create(workspace, mia.credentials, "GAR"),
    beforeCommit: async () => {
      changed = change(workspace, { teamCreation: "admins" });
      await waitersOnLocks(workspace.pool, 2);
    },
  });
  expect(created.status).toBe(201);
  const answer = await changed;
  expect([answer?.status, answer?.body]).toMatchObject([
    200,
    { teamCreation: "admins" },
  ]);
  expect(await teamKeys(workspace)).toContain("GAR");
});
