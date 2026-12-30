import { randomUUID } from "node:crypto";
import type { WorkspaceRole } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import type { Transaction } from "../src/db/client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addUser,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { listed, outcomes, result } from "./outcome-fixtures.ts";
import { listTasks, newTask, refused } from "./task-fixtures.ts";

function pauseAfterAuthentication(tx: Transaction) {
  return tx.execute(sql`LOCK TABLE rate_limit_bucket IN ACCESS EXCLUSIVE MODE`);
}

async function setup(role: WorkspaceRole = "admin") {
  const workspace = await setUpWorkspace();
  const team = await createProject(workspace, workspace.admin, "TEAM");
  const user = await addUser(workspace, "viewer", role, "viewer@example.test");
  const token = await personalToken(workspace, user.credentials, [
    "read",
    "tasks:write",
    ...(role === "admin" ? ["admin"] : []),
  ]);
  return {
    workspace,
    team,
    user,
    token,
    api: outcomes(workspace, token),
    admin: outcomes(workspace, workspace.admin),
    input: { name: "Private", leadTeamId: team.id },
    demote: (tx: Transaction) =>
      tx.execute(
        sql`UPDATE app_user SET role = 'member', owner = false WHERE actor_id = ${user.id}`,
      ),
  };
}

test("the no-project filter hides private tasks after the authenticated admin is demoted", async () => {
  const { workspace, team, user, token, admin, input, demote } = await setup();
  const joined = await createProject(workspace, workspace.admin, "JOINED");
  await setMember(workspace, joined.key, user.id);
  const item = result(await admin.create(input), 201);
  await newTask(workspace, workspace.admin, {
    projectId: team.id,
    title: "Private with a project",
    outcomeId: item.id,
  });
  await newTask(workspace, workspace.admin, {
    projectId: team.id,
    title: "Private without a project",
  });
  const visible = await newTask(workspace, workspace.admin, {
    projectId: joined.id,
    title: "Visible without a project",
  });
  const read = await requestDuringChange(workspace, {
    lock: pauseAfterAuthentication,
    request: () => listTasks(workspace, token, "outcome=none"),
    beforeCommit: demote,
  });
  expect(read.data.map(({ id }) => id)).toEqual([visible.id]);
}, 30000);

test.each(["list", "get"])(
  "%s hides a project created after the authenticated admin is demoted",
  async (operation) => {
    const { workspace, team, api, admin, demote } = await setup();
    const id = randomUUID();
    const read = await requestDuringChange(workspace, {
      lock: pauseAfterAuthentication,
      request: () => (operation === "list" ? api.list() : api.get(id)),
      beforeCommit: async (tx) => {
        await demote(tx);
        await tx.execute(sql`INSERT INTO outcome_team (outcome_id, team_id)
          VALUES (${id}, ${team.id})`);
        await tx.execute(sql`INSERT INTO outcome (id, name, lead_team_id)
          VALUES (${id}, 'Private', ${team.id})`);
      },
    });
    expect(result(await admin.get(id)).leadTeamId).toBe(team.id);
    if (operation === "list") expect(listed(read).data).toEqual([]);
    else refused(read, "not-found");
  },
  30000,
);

test("creation replay refuses a project when the authenticated owner is demoted and loses membership", async () => {
  const { workspace, team, user, api, input, demote } = await setup();
  await setMember(workspace, team.key, user.id);
  const session = outcomes(workspace, user.credentials);
  const replay = await requestDuringChange(workspace, {
    lock: pauseAfterAuthentication,
    request: () => api.create(input, "once"),
    beforeCommit: async (tx) => {
      result(await session.create(input, "once"), 201);
      await demote(tx);
      await tx.execute(
        sql`DELETE FROM project_member WHERE project_id = ${team.id} AND actor_id = ${user.id}`,
      );
    },
  });
  refused(replay, "not-found");
  expect(replay.headers.has("Idempotency-Replayed")).toBe(false);
}, 30000);

test("a token without the admin scope keeps a member's view when its owner is promoted after authentication", async () => {
  const { workspace, user, api, admin, input } = await setup("member");
  result(await admin.create(input), 201);
  const read = await requestDuringChange(workspace, {
    lock: pauseAfterAuthentication,
    request: () => api.list("?team=TEAM"),
    beforeCommit: (tx) =>
      tx.execute(
        sql`UPDATE app_user SET role = 'admin' WHERE actor_id = ${user.id}`,
      ),
  });
  refused(read, "not-found");
}, 30000);

test.each(["create", "edit", "archive", "restore"] as const)(
  "%s refuses a project outside the caller's teams after demotion",
  async (operation) => {
    const { workspace, api, admin, input, demote } = await setup();
    const item = result(await admin.create(input), 201);
    const before =
      operation === "restore" ? result(await admin.archive(item.id)) : item;
    const requests = {
      create: () => api.create(input),
      edit: () => api.edit(item.id, { name: "Changed" }),
      archive: () => api.archive(item.id),
      restore: () => api.restore(item.id),
    };
    const write = await requestDuringChange(workspace, {
      lock: pauseAfterAuthentication,
      request: requests[operation],
      beforeCommit: demote,
    });
    refused(write, "not-found");
    expect(result(await admin.get(item.id))).toEqual(before);
  },
  30000,
);

test("deactivation after authentication denies access even with team membership", async () => {
  const { workspace, team, user, api, admin, input } = await setup("member");
  await setMember(workspace, team.key, user.id);
  const item = result(await admin.create(input), 201);
  const read = await requestDuringChange(workspace, {
    lock: pauseAfterAuthentication,
    request: () => api.get(item.id),
    beforeCommit: (tx) =>
      tx.execute(
        sql`UPDATE actor SET deactivated_at = now() WHERE id = ${user.id}`,
      ),
  });
  refused(read, "not-found");
}, 30000);
