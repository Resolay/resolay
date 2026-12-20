import { randomUUID } from "node:crypto";
import {
  ChatTarget,
  contractRoutes,
  openApiDocument,
  Project,
  problemType,
  Status,
  TaskWriteResult,
  WebhookWithSecret,
} from "@resolay/schema";
import { expect, test } from "vitest";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { type Credentials, dispatcherFor, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { startReceiver } from "./receiver.ts";
import { act, newTask, person, statusIdOf } from "./task-fixtures.ts";

test("every project operation has a Team twin with an independent operation ID", () => {
  const operations = (prefix: string) =>
    contractRoutes
      .filter(({ path }) => path === prefix || path.startsWith(`${prefix}/`))
      .map(({ method, path }) => `${method} ${path.slice(prefix.length)}`)
      .sort();

  expect(operations("/api/v1/teams")).toEqual(operations("/api/v1/projects"));
  const paths = Object.values(openApiDocument().paths ?? {});
  const ids = paths.flatMap((path) =>
    Object.values(path).flatMap((operation) =>
      typeof operation?.operationId === "string" ? [operation.operationId] : [],
    ),
  );
  expect(new Set(ids).size).toBe(ids.length);
  expect(
    ids
      .filter((id) => /^(list|create|get|update|set|remove)Team/.test(id))
      .sort(),
  ).toEqual([
    "createTeam",
    "createTeamChatIntegration",
    "createTeamStatus",
    "getTeam",
    "listTeamChatIntegrations",
    "listTeamMembers",
    "listTeamStatuses",
    "listTeams",
    "removeTeamMember",
    "setTeamMember",
    "updateTeam",
  ]);
});

test("Team routes and legacy project routes return the same bytes and status", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const project = await createProject(workspace, admin, "ENG");
  const member = await person(workspace, "member");
  const outsider = await person(workspace, "outsider");
  const agent = await addAgent(workspace, "agent");
  await setMember(workspace, project.key, member.id);
  await setMember(workspace, project.key, agent.id);
  const agentCredentials = await agentToken(workspace, agent);
  const receiver = await startReceiver();
  const channel = { target: ChatTarget.options[0], url: receiver.url };
  const memberPath = `/ENG/members/${member.id}`;
  const fields = { name: "Updated" };

  function request(
    prefix: "projects" | "teams",
    method: string,
    suffix: string,
    as: Credentials,
    body?: unknown,
  ) {
    return send(app, method, `/api/v1/${prefix}${suffix}`, { as, body });
  }

  async function compare(
    method: string,
    suffix: string,
    as: Credentials,
    body?: unknown,
    beforeTwin?: () => Promise<void>,
  ) {
    const legacy = await request("projects", method, suffix, as, body);
    await beforeTwin?.();
    const twin = await request("teams", method, suffix, as, body);
    expect([twin.status, twin.text], `${method} ${suffix}`).toEqual([
      legacy.status,
      legacy.text,
    ]);
    return twin.status;
  }

  await act(
    workspace,
    admin,
    "POST",
    "/api/v1/projects/ENG/chat-integrations",
    channel,
  );
  for (const as of [
    admin,
    member.credentials,
    outsider.credentials,
    agentCredentials,
  ]) {
    for (const suffix of [
      "",
      "/ENG",
      "/ENG/members",
      "/ENG/statuses",
      "/ENG/chat-integrations",
    ]) {
      await compare("GET", suffix, as);
    }
  }
  expect(await compare("PATCH", "/ENG", admin, fields)).toBe(200);
  expect(await compare("PUT", memberPath, admin, { role: "admin" })).toBe(200);
  expect(
    await compare("DELETE", memberPath, admin, undefined, () =>
      setMember(workspace, project.key, member.id, "admin"),
    ),
  ).toBe(204);
  expect(
    await compare("PUT", memberPath, admin, { role: "member" }, () =>
      act(workspace, admin, "DELETE", `/api/v1/projects${memberPath}`),
    ),
  ).toBe(201);
  expect(
    await compare("POST", "", agentCredentials, { key: "NEW", name: "New" }),
  ).toBe(403);
  expect(await compare("POST", "", admin, { key: "ENG", name: "Taken" })).toBe(
    409,
  );
  expect(
    await compare(
      "POST",
      "/ENG/chat-integrations",
      outsider.credentials,
      channel,
    ),
  ).toBe(404);

  const create = { key: "NEW", name: "New" };
  const oldProject = await request("projects", "POST", "", admin, create);
  const newTeam = await request("teams", "POST", "", admin, {
    ...create,
    key: "NEW2",
  });
  expect([oldProject.status, newTeam.status]).toEqual([201, 201]);
  const {
    id: oldId,
    createdAt: oldDate,
    ...projectFields
  } = Project.parse(oldProject.body);
  const {
    id: newId,
    createdAt: newDate,
    ...teamFields
  } = Project.parse(newTeam.body);
  expect(oldId).not.toBe(newId);
  expect([oldDate, newDate]).toEqual([expect.any(String), expect.any(String)]);
  expect(teamFields).toEqual({
    ...projectFields,
    key: "NEW2",
    myRole: "admin",
  });

  const status = { name: "Review", type: "started", color: "#6699cc" };
  const oldStatus = await request(
    "projects",
    "POST",
    "/ENG/statuses",
    admin,
    status,
  );
  expect(oldStatus.status).toBe(201);
  const parsedStatus = Status.parse(oldStatus.body);
  const moveTo = await statusIdOf(workspace, project.key, "started");
  await act(
    workspace,
    admin,
    "DELETE",
    `/api/v1/statuses/${parsedStatus.id}?moveTo=${moveTo}`,
  );
  const twinStatus = await request(
    "teams",
    "POST",
    "/ENG/statuses",
    admin,
    status,
  );
  expect(twinStatus.status).toBe(201);
  expect(twinStatus.body).toEqual({
    ...parsedStatus,
    id: expect.any(String),
    teamId: project.id,
  });

  const oldChannel = await request(
    "projects",
    "POST",
    "/ENG/chat-integrations",
    admin,
    channel,
  );
  const twinChannel = await request(
    "teams",
    "POST",
    "/ENG/chat-integrations",
    admin,
    channel,
  );
  expect([oldChannel.status, twinChannel.status]).toEqual([201, 201]);
  expect(twinChannel.body).toEqual({
    ...(oldChannel.body as object),
    id: expect.any(String),
    scope: expect.objectContaining({
      projectId: project.id,
      teamId: project.id,
    }),
  });
}, 30_000);

test("every input that receives both names points to the second name in request order", async () => {
  const workspace = await setUpWorkspace();
  const project = await createProject(workspace, workspace.admin, "ENG");
  const ref = randomUUID();
  const forms = [
    { method: "POST", path: "/tasks", fields: { title: "Both" } },
    { method: "PATCH", path: `/tasks/${ref}`, fields: {} },
    {
      method: "POST",
      path: "/labels",
      fields: { name: "Both", color: "#6699cc" },
    },
    { method: "POST", path: "/label-groups", fields: { name: "Both" } },
    {
      method: "POST",
      path: "/view-preferences",
      fields: { type: "user", viewType: "allTasks", preferences: {} },
      key: "team",
    },
    {
      method: "POST",
      path: "/webhooks",
      fields: { url: "https://receiver.example.test/hook" },
      nested: "filter",
    },
    { method: "PATCH", path: `/webhooks/${ref}`, fields: {}, nested: "filter" },
  ] as const;

  async function check(
    method: string,
    path: string,
    input: "query" | "body",
    pointer: string,
    body?: unknown,
  ) {
    const result = await send(workspace.app, method, `/api/v1${path}`, {
      as: workspace.admin,
      body,
    });
    expect(result.status, `${method} ${path}`).toBe(400);
    expect(result.body).toMatchObject({
      type: problemType("validation"),
      errors: [{ in: input, pointer }],
    });
  }

  for (const form of forms) {
    const nested = "nested" in form;
    const keys = nested
      ? ["projectIds", "teamIds"]
      : "key" in form
        ? ["project", "team"]
        : ["projectId", "teamId"];
    const value = nested
      ? [project.id]
      : "key" in form
        ? project.key
        : project.id;
    for (const [first, second] of [keys, [...keys].reverse()] as [
      string,
      string,
    ][]) {
      const pair = { [first]: value, [second]: value };
      const body = nested
        ? { ...form.fields, filter: pair }
        : { ...form.fields, ...pair };
      await check(
        form.method,
        form.path,
        "body",
        `${nested ? "/filter" : ""}/${second}`,
        body,
      );
    }
  }
  for (const path of [
    "/tasks",
    "/labels",
    "/label-groups",
    "/view-preferences",
  ]) {
    const view = path === "/view-preferences" ? "&viewType=allTasks" : "";
    await check("GET", `${path}?project=ENG&team=ENG${view}`, "query", "/team");
    await check(
      "GET",
      `${path}?team=ENG&project=ENG${view}`,
      "query",
      "/project",
    );
  }
  await check("POST", "/tasks", "body", "/projectId", {
    title: "Missing team",
  });
  await check("POST", "/view-preferences", "body", "/project", {
    type: "user",
    viewType: "allTasks",
    preferences: {},
  });
}, 30_000);

test("Team fields are returned for legacy and Team inputs, with one idempotency record per write", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const eng = await createProject(workspace, admin, "ENG");
  const ops = await createProject(workspace, admin, "OPS");

  const headers = { "idempotency-key": randomUUID() };
  const created = await send(app, "POST", "/api/v1/tasks", {
    as: admin,
    headers,
    body: { projectId: eng.id, title: "Task" },
  });
  const replayed = await send(app, "POST", "/api/v1/tasks", {
    as: admin,
    headers,
    body: { teamId: eng.id, title: "Task" },
  });
  expect([created.status, replayed.status]).toEqual([201, 201]);
  expect(replayed.body).toEqual(created.body);
  const { task } = TaskWriteResult.parse(created.body);
  expect(task.teamId).toBe(eng.id);

  const moved = await send(app, "PATCH", `/api/v1/tasks/${task.id}`, {
    as: admin,
    body: { teamId: ops.id },
  });
  expect(moved.status).toBe(200);
  expect(moved.body).toMatchObject({
    task: { projectId: ops.id, teamId: ops.id, identifier: "OPS-1" },
    change: {
      change: { changes: { projectId: { from: eng.id, to: ops.id } } },
    },
  });
  expect(
    TaskWriteResult.parse(moved.body).change?.change.changes,
  ).not.toHaveProperty("teamId");

  for (const [name, otherFields] of [
    ["label-groups", {}],
    ["labels", { color: "#6699cc" }],
  ] as const) {
    const scoped = await send(app, "POST", `/api/v1/${name}`, {
      as: admin,
      body: { ...otherFields, name: "Scoped", teamId: ops.id },
    });
    expect(scoped.status).toBe(201);
    expect(scoped.body).toMatchObject({ projectId: ops.id, teamId: ops.id });
    const global = await send(app, "POST", `/api/v1/${name}`, {
      as: admin,
      body: { ...otherFields, name: "Global", teamId: null },
    });
    expect(global.status).toBe(201);
    expect(global.body).toMatchObject({ projectId: null, teamId: null });
  }
  const prefs = await send(app, "POST", "/api/v1/view-preferences", {
    as: admin,
    body: {
      type: "user",
      viewType: "allTasks",
      preferences: { layout: "board" },
      team: ops.key,
    },
  });
  expect(prefs.status).toBe(201);
  expect(prefs.body).toMatchObject({ projectId: ops.id, teamId: ops.id });
  for (const path of [
    "/tasks",
    "/labels",
    "/label-groups",
    "/view-preferences",
  ]) {
    const view = path === "/view-preferences" ? "&viewType=allTasks" : "";
    const legacy = await send(app, "GET", `/api/v1${path}?project=OPS${view}`, {
      as: admin,
    });
    const twin = await send(app, "GET", `/api/v1${path}?team=OPS${view}`, {
      as: admin,
    });
    expect([twin.status, twin.text]).toEqual([200, legacy.text]);
  }
  const graph = await send(app, "GET", `/api/v1/tasks/${task.id}/graph`, {
    as: admin,
  });
  expect(graph.body).toMatchObject({
    nodes: [{ projectId: ops.id, teamId: ops.id }],
  });
  const me = await send(app, "GET", "/api/v1/me", { as: admin });
  const caller = me.body as { teams: unknown; projects: unknown };
  expect(caller.teams).toEqual(caller.projects);
}, 30_000);

test("Team filters match deliveries and task snapshots from earlier events gain the Team ID", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const eng = await createProject(workspace, admin, "ENG");
  const ops = await createProject(workspace, admin, "OPS");
  const receiver = await startReceiver();
  const webhook = await send(app, "POST", "/api/v1/webhooks", {
    as: admin,
    body: {
      url: receiver.url,
      filter: { teamIds: [eng.id], types: ["task.created"] },
    },
  });
  expect(webhook.status).toBe(201);
  const hook = WebhookWithSecret.parse(webhook.body);
  expect(hook.filter).toMatchObject({
    teamIds: [eng.id],
    projectIds: [eng.id],
  });

  const task = await newTask(workspace, admin, {
    title: "Delivered",
    projectId: eng.id,
  });
  await newTask(workspace, admin, {
    title: "Outside filter",
    projectId: ops.id,
  });
  const stored = await pool.query<{ data: { object: object } }>(
    "SELECT data FROM event WHERE type = 'task.created' AND task_id = $1",
    [task.id],
  );
  expect(stored.rows[0]?.data.object).toMatchObject({ projectId: eng.id });
  expect(stored.rows[0]?.data.object).not.toHaveProperty("teamId");
  await dispatchOnce(dispatcherFor(workspace));
  const [delivery] = await receiver.waitFor(1);
  expect(JSON.parse(delivery?.body ?? "null")).toMatchObject({
    type: "task.created",
    projectId: eng.id,
    teamId: eng.id,
    data: { object: { id: task.id, projectId: eng.id, teamId: eng.id } },
  });
  const changed = await send(app, "PATCH", `/api/v1/webhooks/${hook.id}`, {
    as: admin,
    body: { filter: { teamIds: [ops.id] } },
  });
  expect(changed.status).toBe(200);
  expect(changed.body).toMatchObject({
    filter: { teamIds: [ops.id], projectIds: [ops.id] },
  });
}, 30_000);
