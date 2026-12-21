import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { runAdminCommand } from "./admin-run.ts";
import { type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { refused } from "./task-fixtures.ts";

const orders = ["project write", "deactivation"] as const;

async function raceDeactivation<T>(
  workspace: Workspace,
  gate: Awaited<ReturnType<typeof heldTransaction>>,
  first: (typeof orders)[number],
  write: () => Promise<Sent>,
  deactivate: () => Promise<T>,
) {
  const start = <R>(request: () => Promise<R>) => {
    const pending = request();
    settledBeforeTeardown(pending);
    return pending;
  };
  let projectWrite: Promise<Sent>;
  let deactivation: Promise<T>;
  if (first === "project write") {
    projectWrite = start(write);
    await untilWaitingOnALock(workspace, {
      waiters: [projectWrite],
      blockedBy: gate.pid,
    });
    deactivation = start(deactivate);
  } else {
    deactivation = start(deactivate);
    await untilWaitingOnALock(workspace, {
      waiters: [deactivation],
      blockedBy: gate.pid,
    });
    projectWrite = start(write);
  }
  await untilWaitingOnALock(workspace, {
    waiters: [projectWrite, deactivation],
    atLeast: 2,
  });
  await gate.end("COMMIT");
  return Promise.all([projectWrite, deactivation]);
}

test.each(orders)(
  "an agent's project write and an admin description change with deactivation finish with %s first",
  async (first) => {
    const workspace = await setUpWorkspace();
    const team = await createProject(workspace, workspace.admin, "TEAM");
    const agent = await addAgent(workspace, "worker");
    await setMember(workspace, team.key, agent.id);
    const api = outcomes(workspace, await agentToken(workspace, agent));
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT id FROM actor WHERE id = $1 FOR UPDATE", [
      agent.id,
    ]);
    const [write, patch] = await raceDeactivation(
      workspace,
      gate,
      first,
      () => api.create({ name: "Delivery", leadTeamId: team.id }),
      () =>
        send(workspace.app, "PATCH", `/api/v1/agents/${agent.id}`, {
          as: workspace.admin,
          body: { description: "Retired", deactivated: true },
        }),
    );
    expect(patch.status).toBe(200);
    expect(patch.body).toMatchObject({
      description: "Retired",
      deactivatedAt: expect.any(String),
    });
    if (first === "project write")
      expect(result(write, 201).leadTeamId).toBe(team.id);
    else refused(write, "not-found");
  },
  30000,
);

test.each(orders)(
  "project lead assignment and CLI deactivation finish with %s first",
  async (first) => {
    const workspace = await setUpWorkspace();
    const team = await createProject(workspace, workspace.admin, "TEAM");
    const email = "lead@example.test";
    const lead = await addUser(workspace, "lead", "member", email);
    await setMember(workspace, team.key, lead.id);
    const api = outcomes(workspace, workspace.admin);
    const item = result(
      await api.create({ name: "Delivery", leadTeamId: team.id }),
      201,
    );
    const gate = await heldTransaction(workspace);
    await gate.query(
      "SELECT project_id FROM project_member WHERE actor_id = $1 FOR UPDATE",
      [lead.id],
    );
    const [write, output] = await raceDeactivation(
      workspace,
      gate,
      first,
      () => api.edit(item.id, { leadId: lead.id }),
      () => runAdminCommand(workspace.url, ["deactivate", "--email", email]),
    );
    expect(output).toContain(`Deactivated ${email}`);
    if (first === "project write") expect(result(write).leadId).toBe(lead.id);
    else refused(write, "actor-not-member");
    expect(result(await api.get(item.id)).leadId).toBe(
      first === "project write" ? lead.id : null,
    );
  },
  30000,
);

test("a project write reads the caller's current role after waiting for the actor", async () => {
  const workspace = await setUpWorkspace();
  const team = await createProject(workspace, workspace.admin, "TEAM");
  const user = await addUser(
    workspace,
    "viewer",
    "admin",
    "viewer@example.test",
  );
  const api = outcomes(workspace, user.credentials);
  const write = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(sql`SELECT id FROM actor WHERE id = ${user.id} FOR UPDATE`),
    request: () => api.create({ name: "Private", leadTeamId: team.id }),
    beforeCommit: (tx) =>
      tx.execute(
        sql`UPDATE app_user SET role = 'member' WHERE actor_id = ${user.id}`,
      ),
  });
  refused(write, "not-found");
}, 30000);
