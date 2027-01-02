import { AgentTasksPage, type ListedTask, TaskListPage } from "@resolay/schema";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  adminId,
  agentToken,
  changeVisibility,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  newTask,
  patchTask,
  person,
  projectStatuses,
  taskAction,
} from "./task-fixtures.ts";

async function perAgentUnion(
  app: Awaited<ReturnType<typeof setUpWorkspace>>["app"],
  as: Credentials,
  agentIds: string[],
  params: { blocked?: boolean | undefined; view?: string | undefined } = {},
) {
  let view: { id: string; version: number } | undefined;
  const pages = await Promise.all(
    [...agentIds].sort().map(async (agentId) => {
      const query = new URLSearchParams({
        holder: agentId,
        open: "true",
        sort: "statusHolderSince",
        limit: "50",
        rowContext: "true",
        holderActivity: "true",
      });
      if (params.blocked !== undefined)
        query.set("blocked", String(params.blocked));
      if (params.view !== undefined) query.set("view", params.view);
      const response = await send(app, "GET", `/api/v1/tasks?${query}`, { as });
      expect(response.status).toBe(200);
      return { agentId, page: TaskListPage.parse(response.body) };
    }),
  );
  const groups: {
    agentId: string;
    data: ListedTask[];
    nextCursor: string | null;
  }[] = [];
  for (const { agentId, page } of pages) {
    if (page.view) view = page.view;
    if (page.data.length > 0) {
      const data = page.data.map((row) => {
        const listed = { ...row };
        delete listed.duplicateOf;
        return listed;
      });
      groups.push({
        agentId,
        data,
        nextCursor: page.nextCursor,
      });
    }
  }
  return { data: groups, nextAgent: null, ...(view && { view }) };
}

test("agent-tasks matches the union of per-agent task lists across callers and filters", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const lead = await person(workspace, "lead");
  const member = await person(workspace, "member");
  const visitor = await person(workspace, "visitor");
  const publicTeam = await createProject(workspace, lead.credentials, "PUB");
  const privateTeam = await createProject(workspace, lead.credentials, "PRIV");
  expect(
    (
      await changeVisibility(
        workspace,
        lead.credentials,
        publicTeam.key,
        "public",
      )
    ).status,
  ).toBe(200);
  await setMember(
    workspace,
    privateTeam.key,
    member.id,
    "member",
    lead.credentials,
  );

  const alpha = await addAgent(workspace, "alpha");
  const beta = await addAgent(workspace, "beta");
  const former = await addAgent(workspace, "former");
  const idle = await addAgent(workspace, "idle");
  const agentIds = [alpha.id, beta.id, former.id, idle.id];
  for (const agent of [alpha, beta, former, idle]) {
    await setMember(
      workspace,
      publicTeam.key,
      agent.id,
      "member",
      lead.credentials,
    );
    await setMember(
      workspace,
      privateTeam.key,
      agent.id,
      "member",
      lead.credentials,
    );
  }
  const agentCreds = await agentToken(workspace, alpha, [
    "read",
    "comments:write",
  ]);

  const parentPublic = await newTask(workspace, lead.credentials, {
    projectId: publicTeam.id,
    title: "Public parent",
    assigneeId: lead.id,
  });
  const parentPrivate = await newTask(workspace, lead.credentials, {
    projectId: privateTeam.id,
    title: "Private parent",
    assigneeId: lead.id,
  });
  const hiddenBlocker = await newTask(workspace, lead.credentials, {
    projectId: privateTeam.id,
    title: "Hidden blocker",
    assigneeId: lead.id,
  });

  const pubAlpha = await newTask(workspace, lead.credentials, {
    projectId: publicTeam.id,
    title: "Public alpha blocked",
    assigneeId: lead.id,
    delegateId: alpha.id,
    parentId: parentPublic.id,
    blockedBy: [hiddenBlocker.id],
  });
  await newTask(workspace, lead.credentials, {
    projectId: publicTeam.id,
    title: "Public beta open",
    assigneeId: beta.id,
  });
  await newTask(workspace, lead.credentials, {
    projectId: privateTeam.id,
    title: "Private alpha open",
    assigneeId: alpha.id,
    parentId: parentPrivate.id,
  });
  await newTask(workspace, lead.credentials, {
    projectId: publicTeam.id,
    title: "Former agent task",
    assigneeId: former.id,
  });
  const statuses = await projectStatuses(workspace, publicTeam.key);
  const completed = statuses.find((s) => s.type === "completed");
  if (!completed) throw new Error("Missing completed status");
  await newTask(workspace, lead.credentials, {
    projectId: publicTeam.id,
    title: "Completed alpha task",
    assigneeId: alpha.id,
    statusId: completed.id,
  });
  const archived = await newTask(workspace, lead.credentials, {
    projectId: publicTeam.id,
    title: "Archived beta task",
    assigneeId: beta.id,
  });
  expect(
    (await taskAction(workspace, lead.credentials, archived.id, "archive"))
      .status,
  ).toBe(200);
  expect(
    (
      await send(app, "POST", `/api/v1/tasks/${pubAlpha.id}/comments`, {
        as: agentCreds,
        body: { body: "Working on it." },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await send(app, "PATCH", `/api/v1/agents/${former.id}`, {
        as: admin,
        body: { deactivated: true },
      })
    ).status,
  ).toBe(200);

  const pubViewRes = await send(app, "POST", "/api/v1/views", {
    as: lead.credentials,
    body: {
      teamId: publicTeam.id,
      name: "Public view",
      shared: true,
      filter: [],
    },
  });
  expect(pubViewRes.status).toBe(201);
  const pubView = pubViewRes.body as { id: string; version: number };

  const privViewRes = await send(app, "POST", "/api/v1/views", {
    as: lead.credentials,
    body: {
      teamId: privateTeam.id,
      name: "Private view",
      shared: true,
      filter: [],
    },
  });
  expect(privViewRes.status).toBe(201);
  const privView = privViewRes.body as { id: string; version: number };

  const callers: {
    name: string;
    creds: Credentials;
    canSeePrivView: boolean;
  }[] = [
    {
      name: "member of private team",
      creds: member.credentials,
      canSeePrivView: true,
    },
    {
      name: "public visitor",
      creds: visitor.credentials,
      canSeePrivView: false,
    },
    { name: "workspace owner", creds: admin, canSeePrivView: false },
    { name: "agent credential", creds: agentCreds, canSeePrivView: true },
  ];

  for (const caller of callers) {
    for (const blocked of [undefined, true, false] as const) {
      const views: (string | undefined)[] = [
        undefined,
        pubView.id,
        ...(caller.canSeePrivView ? [privView.id] : []),
      ];
      for (const view of views) {
        const query = new URLSearchParams();
        if (blocked !== undefined) query.set("blocked", String(blocked));
        if (view !== undefined) query.set("view", view);
        const suffix = query.size > 0 ? `?${query}` : "";
        const res = await send(app, "GET", `/api/v1/agent-tasks${suffix}`, {
          as: caller.creds,
        });
        expect(
          res.status,
          `${caller.name} blocked=${blocked} view=${view}`,
        ).toBe(200);
        const actual = AgentTasksPage.parse(res.body);
        const expected = await perAgentUnion(app, caller.creds, agentIds, {
          blocked,
          view,
        });
        expect(actual).toEqual(expected);
      }
    }
  }

  expect(
    (
      await send(app, "GET", `/api/v1/agent-tasks?view=${privView.id}`, {
        as: visitor.credentials,
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await send(app, "GET", "/api/v1/agent-tasks?view=not-a-uuid", {
        as: admin,
      })
    ).status,
  ).toBe(400);
}, 15_000);

test("agent-tasks cursor continues seamlessly in GET /tasks and rejects changed view", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const team = await createProject(workspace, admin, "PAGE");
  const agent = await addAgent(workspace, "pager");
  await setMember(workspace, team.key, agent.id);

  const statuses = await projectStatuses(workspace, team.key);
  const rankedStatuses = (["started", "unstarted", "backlog"] as const).map(
    (type) => {
      const found = statuses.find((status) => status.type === type);
      if (!found) throw new Error(`Missing status ${type}`);
      return found.id;
    },
  );
  const { rows: seeded } = await workspace.pool.query<{ id: string }>(
    `with place as (
      insert into task_alias (project_id, number, task_id)
        select $1, n, uuidv7() from generate_series(1, 120) n returning *
    ), made as (
      insert into task (id, project_id, number, creator_id, assignee_id, title, status_id, status_since, holder_since)
      select task_id, project_id, number, $2, $3, 'Task ' || number, ($4::uuid[])[(number - 1) % 3 + 1],
        now() - interval '1 hour' + number * interval '1 ms', now() - interval '1 hour' + number * interval '1 ms'
      from place returning id, status_id, number
    )
    select id from made order by array_position($4::uuid[], status_id), number`,
    [team.id, await adminId(workspace), agent.id, rankedStatuses],
  );

  const firstRes = await send(app, "GET", "/api/v1/agent-tasks", { as: admin });
  expect(firstRes.status).toBe(200);
  const firstPage = AgentTasksPage.parse(firstRes.body);
  expect(firstPage.nextAgent).toBeNull();
  expect(firstPage.data).toHaveLength(1);
  const group = firstPage.data[0];
  expect(group?.agentId).toBe(agent.id);
  expect(group?.data).toHaveLength(50);
  expect(group?.nextCursor).not.toBeNull();

  const next = () =>
    send(
      app,
      "GET",
      `/api/v1/tasks?holder=${agent.id}&open=true&sort=statusHolderSince&limit=50&rowContext=true&holderActivity=true&cursor=${encodeURIComponent(group?.nextCursor ?? "")}`,
      { as: admin },
    );
  const secondRes = await next();
  expect(secondRes.status).toBe(200);
  const secondPage = TaskListPage.parse(secondRes.body);
  expect(secondPage.data).toHaveLength(50);
  expect(secondPage.nextCursor).not.toBeNull();
  const thirdRes = await send(
    app,
    "GET",
    `/api/v1/tasks?holder=${agent.id}&open=true&sort=statusHolderSince&limit=50&rowContext=true&holderActivity=true&cursor=${secondPage.nextCursor}`,
    { as: admin },
  );
  expect(thirdRes.status).toBe(200);
  const thirdPage = TaskListPage.parse(thirdRes.body);
  expect(thirdPage.data).toHaveLength(20);
  expect(thirdPage.nextCursor).toBeNull();

  const combined = [
    ...(group?.data ?? []),
    ...secondPage.data,
    ...thirdPage.data,
  ].map((t) => t.id);
  expect(combined).toEqual(seeded.map(({ id }) => id));
  expect(firstPage).toEqual(await perAgentUnion(app, admin, [agent.id]));

  const boundary = group?.data.at(-1);
  if (!boundary) throw new Error("Missing cursor task");
  expect(
    (
      await patchTask(workspace, admin, boundary.id, {
        statusId: rankedStatuses[0],
      })
    ).status,
  ).toBe(200);
  const continued = await next();
  expect(continued.status).toBe(200);
  expect(TaskListPage.parse(continued.body)).toEqual(secondPage);

  const viewRes = await send(app, "POST", "/api/v1/views", {
    as: admin,
    body: { teamId: team.id, name: "All paged", shared: true, filter: [] },
  });
  expect(viewRes.status).toBe(201);
  const view = viewRes.body as { id: string; version: number };

  const scopedRes = await send(
    app,
    "GET",
    `/api/v1/agent-tasks?view=${view.id}`,
    { as: admin },
  );
  expect(scopedRes.status).toBe(200);
  const scoped = AgentTasksPage.parse(scopedRes.body);
  expect(scoped.view).toEqual({ id: view.id, version: view.version });
  const scopedCursor = scoped.data[0]?.nextCursor;
  expect(scopedCursor).not.toBeNull();

  const scopedNext = await send(
    app,
    "GET",
    `/api/v1/tasks?holder=${agent.id}&view=${view.id}&open=true&sort=statusHolderSince&limit=50&rowContext=true&holderActivity=true&cursor=${encodeURIComponent(scopedCursor ?? "")}`,
    { as: admin },
  );
  expect(scopedNext.status).toBe(200);
  expect(TaskListPage.parse(scopedNext.body).data).toHaveLength(50);

  const updatedRes = await send(app, "PATCH", `/api/v1/views/${view.id}`, {
    as: admin,
    body: { name: "All paged v2" },
  });
  expect(updatedRes.status).toBe(200);
  const updated = updatedRes.body as { id: string; version: number };
  expect(updated.version).toBeGreaterThan(view.version);

  const staleNext = await send(
    app,
    "GET",
    `/api/v1/tasks?holder=${agent.id}&view=${view.id}&open=true&sort=statusHolderSince&limit=50&rowContext=true&holderActivity=true&cursor=${encodeURIComponent(scopedCursor ?? "")}`,
    { as: admin },
  );
  expect(staleNext.status).toBe(400);

  const freshScopedRes = await send(
    app,
    "GET",
    `/api/v1/agent-tasks?view=${view.id}`,
    { as: admin },
  );
  expect(freshScopedRes.status).toBe(200);
  const freshScoped = AgentTasksPage.parse(freshScopedRes.body);
  expect(freshScoped.view).toEqual({ id: view.id, version: updated.version });
}, 30_000);

test("agent pages contain whole groups and one ranked statement regardless of agent count", async () => {
  const w = await setUpWorkspace();
  const team = await createProject(w, w.admin, "HOLD");
  const author = await adminId(w);
  const statusIds = (await projectStatuses(w, team.key))
    .filter(
      ({ type }) =>
        type === "started" || type === "unstarted" || type === "backlog",
    )
    .map(({ id }) => id);
  expect(statusIds).toHaveLength(3);
  const { rows: agents } = await w.pool.query<{ id: string }>(
    `insert into actor(kind, handle, display_name)
      select 'agent', 'worker-' || n, 'Worker ' || n from generate_series(1,200) n returning id`,
  );
  const ids = agents.map(({ id }) => id).sort();
  await w.pool.query(
    `with aliases as (
      insert into task_alias (project_id, number, task_id)
        select $1, n, uuidv7() from generate_series(1, 20000) n returning *
    )
    insert into task (id, project_id, number, creator_id, assignee_id, title, status_id)
    select task_id, project_id, number, $2, case when number <= 2000 then
      ($4::uuid[])[(number - 1) / 10 + 1] end, 'Task ' || number, ($3::uuid[])[number % 3 + 1] from aliases`,
    [team.id, author, statusIds, ids],
  );
  await w.pool.query("analyze task; analyze actor");
  const path = "/api/v1/agent-tasks";
  const get = async (after?: string) => {
    const response = await send(
      w.app,
      "GET",
      after ? `${path}?after=${after}` : path,
      { as: w.admin },
    );
    expect(response.status).toBe(200);
    return AgentTasksPage.parse(response.body);
  };
  using queries = vi.spyOn(pg.Client.prototype, "query");
  const first = await get();
  expect(first.data.map(({ agentId }) => agentId)).toEqual(ids);
  expect(
    first.data.every(
      ({ data, nextCursor }) => data.length === 10 && nextCursor === null,
    ),
  ).toBe(true);
  expect(first.nextAgent).toBeNull();
  const statements = () =>
    (queries.mock.calls as ReadonlyArray<readonly unknown[]>).flatMap(
      ([config, params]) =>
        config &&
        typeof config === "object" &&
        "text" in config &&
        typeof config.text === "string" &&
        Array.isArray(params)
          ? [{ text: config.text, params }]
          : [],
    );
  const initialStatements = statements();
  const ranked = initialStatements.filter(({ text }) =>
    text.includes("row_number()"),
  );
  expect(ranked).toHaveLength(1);
  for (const { text, params } of ranked) {
    const plan = await w.pool.query<{ "QUERY PLAN": string }>(
      `explain (analyze, buffers) ${text}`,
      params,
    );
    process.stdout.write(
      `${plan.rows.map((row) => row["QUERY PLAN"]).join("\n")}\n`,
    );
  }
  queries.mockClear();
  const oneAgent = await get(ids.at(-2));
  expect(oneAgent.data.map(({ agentId }) => agentId)).toEqual(ids.slice(-1));
  expect(statements()).toHaveLength(initialStatements.length);

  await w.pool.query(
    "update task set assignee_id = ($1::uuid[])[117] where number between 2001 and 2020",
    [ids],
  );
  queries.mockClear();
  const capped = await get();
  expect(statements()).toHaveLength(initialStatements.length);
  expect(capped.nextAgent).toBe(capped.data.at(-1)?.agentId);
  expect(capped.nextAgent).not.toBeNull();
  expect(capped.data.flatMap(({ data }) => data).length).toBeLessThanOrEqual(
    2000,
  );
  const rest = await get(capped.nextAgent ?? undefined);
  expect(rest.nextAgent).toBeNull();
  const groups = [...capped.data, ...rest.data];
  expect(groups.map(({ agentId }) => agentId)).toEqual(ids);
  expect(groups.map(({ data }) => data.length)).toEqual(
    ids.map((_, index) => (index === 116 ? 30 : 10)),
  );
}, 30_000);
