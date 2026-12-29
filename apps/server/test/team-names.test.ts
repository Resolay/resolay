import { randomUUID } from "node:crypto";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import {
  ChatTarget,
  type ContextBundle,
  contextCapBytes,
  contractRoutes,
  openApiDocument,
  Project,
  problemType,
  Status,
  TaskWriteResult,
  WebhookSubscription,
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
import { addOlderWebhook } from "./older-webhooks.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  commentOn,
  newTask,
  person,
  statusIdOf,
} from "./task-fixtures.ts";

test("every project operation has a Team twin with an independent operation ID", () => {
  const operations = (prefix: string) =>
    contractRoutes
      .filter(({ path }) => path === prefix || path.startsWith(`${prefix}/`))
      .map(({ method, path }) => `${method} ${path.slice(prefix.length)}`)
      .sort();

  expect(operations("/api/v1/teams")).toEqual(
    [
      ...operations("/api/v1/projects"),
      "get /{key}/deletion-preview",
      "post /{key}/delete",
      "patch /{key}/task-order",
    ].sort(),
  );
  const document = openApiDocument();
  const paths = Object.values(document.paths ?? {});
  const ids = paths.flatMap((path) =>
    Object.values(path).flatMap((operation) =>
      typeof operation?.operationId === "string" ? [operation.operationId] : [],
    ),
  );
  expect(new Set(ids).size).toBe(ids.length);
  expect(
    ids
      .filter((id) =>
        /^(list|create|get|update|set|remove|delete|restore)Team/.test(id),
      )
      .sort(),
  ).toEqual([
    "createTeam",
    "createTeamChatIntegration",
    "createTeamStatus",
    "deleteTeam",
    "getTeam",
    "getTeamDeletionPreview",
    "listTeamChatIntegrations",
    "listTeamMembers",
    "listTeamStatuses",
    "listTeams",
    "removeTeamMember",
    "restoreTeam",
    "setTeamMember",
    "updateTeam",
  ]);
  const teamChat = document.paths?.["/api/v1/teams/{key}/chat-integrations"];
  expect(teamChat?.get?.responses?.[403]).toMatchObject({
    description: expect.stringContaining("`read` scope"),
  });
  const query = document.paths?.["/api/v1/view-preferences"]?.get?.parameters;
  expect(query).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "project",
        required: false,
        description: expect.stringContaining("either project or team"),
      }),
      expect.objectContaining({ name: "team", required: false }),
    ]),
  );
  expect(document.components?.schemas?.CreateTask).toMatchObject({
    required: expect.arrayContaining(["projectId"]),
  });
  expect(document.components?.schemas?.CreateViewPreferences).toHaveProperty(
    "oneOf.0.required",
    expect.arrayContaining(["project"]),
  );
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
    pullRequestStatuses: oldStatuses,
    ...projectFields
  } = Project.parse(oldProject.body);
  const {
    id: newId,
    createdAt: newDate,
    pullRequestStatuses: newStatuses,
    ...teamFields
  } = Project.parse(newTeam.body);
  expect(oldId).not.toBe(newId);
  expect([oldDate, newDate]).toEqual([expect.any(String), expect.any(String)]);
  expect(Object.keys(newStatuses ?? {})).toEqual(
    Object.keys(oldStatuses ?? {}),
  );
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

test("a Team sent for a view that takes none is refused by the name the caller used", async () => {
  const { app, admin } = await setUpWorkspace();
  for (const [fields, pointer, detail] of [
    [{ team: "ENG" }, "/team", 'Unrecognized key: "team"'],
    [{ project: "ENG" }, "", 'Unrecognized key: "project"'],
    [{ team: "ENG", other: 1 }, "", 'Unrecognized keys: "other", "team"'],
  ] as const) {
    const response = await send(app, "POST", "/api/v1/view-preferences", {
      as: admin,
      body: { type: "user", viewType: "myTasks", preferences: {}, ...fields },
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      errors: [{ in: "body", pointer, detail }],
    });
  }
});

test("validation points to the Team field sent by the caller, including nested filter items", async () => {
  const { app, admin } = await setUpWorkspace();
  for (const field of ["projectId", "teamId"]) {
    const response = await send(app, "POST", "/api/v1/tasks", {
      as: admin,
      body: { [field]: "invalid", title: "Task" },
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      type: problemType("validation"),
      errors: [{ in: "body", pointer: `/${field}` }],
    });
  }

  for (const field of ["projectIds", "teamIds"]) {
    const response = await send(app, "POST", "/api/v1/webhooks", {
      as: admin,
      body: {
        resource: "workspace",
        url: "https://receiver.example.test/hook",
        filter: { [field]: [randomUUID(), "invalid"] },
      },
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      type: problemType("validation"),
      errors: expect.arrayContaining([
        expect.objectContaining({ in: "body", pointer: `/filter/${field}/1` }),
      ]),
    });
  }

  for (const field of ["project", "team"]) {
    const response = await send(
      app,
      "GET",
      `/api/v1/view-preferences?viewType=allTasks&${field}=invalid`,
      { as: admin },
    );
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      type: problemType("validation"),
      errors: [{ in: "query", pointer: `/${field}` }],
    });
  }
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
  expect(created.body).toMatchObject({ task: { teamId: eng.id } });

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

  const opsOnly = await newTask(workspace, admin, {
    teamId: ops.id,
    title: "Matches the filter",
  });
  await act(workspace, admin, "POST", "/api/v1/tasks", {
    projectId: eng.id,
    title: "Outside the filter",
  });
  const expectedIds: Record<string, string[]> = {
    "/tasks": [task.id, opsOnly.id],
  };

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
    await act(workspace, admin, "POST", `/api/v1/${name}`, {
      ...otherFields,
      name: "Outside the filter",
      teamId: eng.id,
    });
    const global = await send(app, "POST", `/api/v1/${name}`, {
      as: admin,
      body: { ...otherFields, name: "Global", teamId: null },
    });
    expect(global.status).toBe(201);
    expect(global.body).toMatchObject({ projectId: null, teamId: null });
    expectedIds[`/${name}`] = [scoped.body, global.body].map(
      (entry) => (entry as { id: string }).id,
    );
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
  expectedIds["/view-preferences"] = [(prefs.body as { id: string }).id];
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
    const rows = (twin.body as { data: { id: string }[] }).data;
    expect(rows.map(({ id }) => id).sort()).toEqual(expectedIds[path]?.sort());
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
  const { id } = await addOlderWebhook(workspace, admin, { url: receiver.url });
  const narrowed = await send(app, "PATCH", `/api/v1/webhooks/${id}`, {
    as: admin,
    body: { filter: { teamIds: [eng.id], types: ["task.created"] } },
  });
  expect(narrowed.status).toBe(200);
  const hook = WebhookSubscription.parse(narrowed.body);
  expect(hook.filter).toEqual({
    projectIds: [eng.id],
    types: ["task.created"],
    involvesOwner: false,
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
  expect(receiver.received.map(({ body }) => JSON.parse(body))).toMatchObject([
    {
      type: "task.created",
      projectId: eng.id,
      teamId: eng.id,
      data: { object: { id: task.id, projectId: eng.id, teamId: eng.id } },
    },
  ]);
  const changed = await send(app, "PATCH", `/api/v1/webhooks/${hook.id}`, {
    as: admin,
    body: { filter: { teamIds: [ops.id] } },
  });
  expect(changed.status).toBe(200);
  expect(changed.body).toMatchObject({
    filter: { projectIds: [ops.id], types: [], involvesOwner: false },
  });
}, 30_000);

test("generated OpenAPI validates workspace-wide labels, label groups and unscoped view preferences", async () => {
  const { app, admin } = await setUpWorkspace();
  const document = openApiDocument();
  const validator = new AjvJsonSchemaValidator();
  async function create(path: string, body: unknown) {
    const result = await send(app, "POST", path, { as: admin, body });
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ projectId: null, teamId: null });
    const response = document.paths?.[path]?.post?.responses?.[201];
    if (!response || !("content" in response)) {
      throw new Error(`Missing generated response for ${path}`);
    }
    const schema = response.content?.["application/json"]?.schema;
    expect(schema).toBeDefined();
    const validate = validator.getValidator({
      ...schema,
      components: document.components,
    });
    expect(validate(result.body)).toMatchObject({
      valid: true,
      errorMessage: undefined,
    });
    expect(
      validate({ ...(result.body as object), teamId: "invalid" }).valid,
    ).toBe(false);
    return result.body as { id: string };
  }

  const group = await create("/api/v1/label-groups", {
    name: "Global",
    teamId: null,
  });
  await create("/api/v1/labels", {
    name: "Global",
    color: "#6699cc",
    groupId: group.id,
    teamId: null,
  });
  await create("/api/v1/view-preferences", {
    type: "user",
    viewType: "myTasks",
    preferences: {},
  });
}, 30_000);

test("reading a stored context at the byte limit preserves its comments and description", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const project = await createProject(workspace, admin, "ENG");
  const agent = await addAgent(workspace, "worker");
  await setMember(workspace, project.key, agent.id);
  const task = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Context",
  });
  await commentOn(workspace, admin, task.id, "Keep this comment");
  await act(workspace, admin, "PATCH", `/api/v1/tasks/${task.id}`, {
    delegateId: agent.id,
  });
  const stored = await pool.query<{
    seq: number;
    data: { context: ContextBundle };
  }>(
    "SELECT seq, data FROM event WHERE task_id = $1 AND type = 'task.delegated'",
    [task.id],
  );
  const row = stored.rows[0];
  if (!row) throw new Error("No delegation event");
  const { context } = row.data;
  const [comment] = context.comments;
  if (!comment) throw new Error("No comment in stored context");
  context.comments = [
    comment,
    ...Array.from({ length: 9 }, () => ({
      ...comment,
      id: randomUUID() as typeof comment.id,
      body: "a".repeat(18_000),
    })),
  ];
  context.task.description = "";
  const padding = contextCapBytes - Buffer.byteLength(JSON.stringify(context));
  context.task.description = "b".repeat(padding);
  expect(Buffer.byteLength(JSON.stringify(context))).toBe(contextCapBytes);
  await pool.query("UPDATE event SET data = $1 WHERE seq = $2", [
    JSON.stringify(row.data),
    row.seq,
  ]);

  const answer = await send(
    app,
    "GET",
    `/api/v1/events?after=${row.seq - 1}&types=task.delegated`,
    { as: admin },
  );
  expect(answer.status).toBe(200);
  const events = (answer.body as { data: { data: { context: unknown } }[] })
    .data;
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    teamId: project.id,
    data: { object: { teamId: project.id } },
  });
  expect(events[0]?.data.context).toEqual(context);
}, 30_000);
