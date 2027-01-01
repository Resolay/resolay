import { randomUUID } from "node:crypto";
import { Label } from "@resolay/schema";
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
import { person, postTask, refused, written } from "./task-fixtures.ts";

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

test("a project write reads the caller's current role after waiting for a change of it", async () => {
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
      tx.execute(
        sql`SELECT 1 FROM app_user WHERE actor_id = ${user.id} FOR UPDATE`,
      ),
    request: () => api.create({ name: "Private", leadTeamId: team.id }),
    beforeCommit: (tx) =>
      tx.execute(
        sql`UPDATE app_user SET role = 'member', owner = false WHERE actor_id = ${user.id}`,
      ),
  });
  refused(write, "not-found");
}, 30000);

test("linked task creation, member deactivation, and a project lead edit all finish", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const team = await createProject(workspace, admin, "TEAM");
  const member = await addUser(
    workspace,
    "owner",
    "member",
    "owner@example.test",
  );
  await setMember(workspace, team.key, member.id);
  const api = outcomes(workspace, admin);
  const item = result(
    await api.create({ name: "Delivery", leadTeamId: team.id }),
    201,
  );
  const label = await send(workspace.app, "POST", "/api/v1/labels", {
    as: admin,
    body: { name: "Work", color: "#eb5757", projectId: team.id },
  });
  expect(label.status).toBe(201);
  const { id: labelId } = Label.parse(label.body);
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT id FROM label WHERE id = $1 FOR UPDATE", [labelId]);

  const link = postTask(workspace, admin, {
    projectId: team.id,
    title: "Assigned project work",
    assigneeId: member.id,
    labelIds: [labelId],
    outcomeId: item.id,
  });
  settledBeforeTeardown(link);
  await untilWaitingOnALock(workspace, {
    waiters: [link],
    blockedBy: gate.pid,
  });
  const deactivate = send(
    workspace.app,
    "PATCH",
    `/api/v1/users/${member.id}`,
    {
      as: admin,
      body: { deactivated: true },
    },
  );
  settledBeforeTeardown(deactivate);
  await untilWaitingOnALock(workspace, {
    waiters: [link, deactivate],
    atLeast: 2,
  });
  const edit = api.edit(item.id, {
    description: "New work",
    leadId: member.id,
  });
  settledBeforeTeardown(edit);
  await untilWaitingOnALock(workspace, {
    waiters: [link, deactivate, edit],
    atLeast: 3,
  });
  await gate.end("COMMIT");

  const [linked, deactivated, edited] = await Promise.all([
    link,
    deactivate,
    edit,
  ]);
  expect(written(linked, 201).task).toMatchObject({
    assigneeId: member.id,
    outcomeId: item.id,
  });
  expect(deactivated.status).toBe(200);
  expect(deactivated.body).toMatchObject({ deactivatedAt: expect.any(String) });
  expect(result(edited)).toMatchObject({
    description: "New work",
    leadId: member.id,
  });
}, 30000);

test("project writes check participation before taking the locks", async () => {
  const workspace = await setUpWorkspace();
  const team = await createProject(workspace, workspace.admin, "TEAM");
  const { credentials } = await person(workspace, "outsider");
  const item = result(
    await outcomes(workspace, workspace.admin).create({
      name: "Delivery",
      leadTeamId: team.id,
    }),
    201,
  );
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT pg_advisory_xact_lock(1, 0)");
  await gate.query("SELECT FROM project WHERE id = $1 FOR UPDATE", [team.id]);
  const writes = Promise.all(
    [item.id, randomUUID()].flatMap((id) => [
      outcomes(workspace, credentials).edit(id, { name: "Renamed" }),
      send(workspace.app, "POST", `/api/v1/outcomes/${id}/updates`, {
        as: credentials,
        body: { body: "Ready", health: "onTrack" },
        headers: { "Idempotency-Key": randomUUID() },
      }),
    ]),
  );
  settledBeforeTeardown(writes);
  for (const sent of await writes) refused(sent, "not-found");
}, 30000);
