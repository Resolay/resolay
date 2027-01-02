import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpError } from "@modelcontextprotocol/sdk/types.js";
import { scopesHeldBy } from "@resolay/schema";
import { expect, inject, onTestFinished, test } from "vitest";
import { type Credentials, listen, send } from "./client.ts";
import {
  addAgentCreatedBy,
  agentToken,
  changeVisibility,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { planningWorld } from "./initiative-fixtures.ts";
import { clientsOf, resourceAnswer, toolAnswer } from "./planning-clients.ts";
import { act, commentOn, person } from "./task-fixtures.ts";

const transports = ["stdio", "/mcp", "/mcp/readonly"] as const;
type Transport = (typeof transports)[number];
type Token = Credentials & { kind: "token" };

const kinds = ["views", "workspace-views", "outcomes"] as const;
const teamUri = (key: string) => `resolay://teams/${key}`;
const byProject = { taskGrouping: "none", groupByProject: true };
const unknownUris = [
  ...kinds.map(
    (kind) => `resolay://${kind}/00000000-0000-7000-8000-000000000000`,
  ),
  teamUri("GONE"),
];
const cli = inject("resolayCli");

async function world(transport: Transport) {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await person(workspace, "mia");
  const lou = await person(workspace, "lou");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  const eng = await createProject(workspace, admin, "ENG");
  for (const { id } of [mia, lou, coder]) await setMember(workspace, "ENG", id);
  const hid = await createProject(workspace, lou.credentials, "HID");
  const open = await createProject(workspace, lou.credentials, "OPEN");
  await changeVisibility(workspace, lou.credentials, "OPEN", "public");

  async function add(
    kind: (typeof kinds)[number],
    { credentials: as }: { credentials: Credentials },
    body: object,
  ) {
    const sent = await send(app, "POST", `/api/v1/${kind}`, {
      as,
      body: { name: "Synthetic", ...body },
    });
    expect(sent.status, sent.text).toBe(201);
    return `resolay://${kind}/${(sent.body as { id: string }).id}`;
  }
  const teams = { field: "team", operator: "is", values: [eng.id, hid.id] };
  const joint = { leadTeamId: hid.id, teamIds: [eng.id] };
  const shared = {
    view: await add("views", lou, { teamId: eng.id, shared: true }),
    all: await add("workspace-views", lou, {
      shared: true,
      filter: [teams],
      display: byProject,
    }),
    project: await add("outcomes", lou, joint),
    team: teamUri("ENG"),
  };
  const own = {
    view: await add("views", mia, { teamId: eng.id }),
    all: await add("workspace-views", mia, {}),
  };
  const openView = await add("views", lou, { teamId: open.id, shared: true });
  const hidden = [
    openView,
    await add("views", lou, { teamId: hid.id, shared: true }),
    await add("views", lou, { teamId: eng.id }),
    await add("workspace-views", lou, {}),
    await add("outcomes", lou, { leadTeamId: hid.id }),
    teamUri("HID"),
    teamUri("OPEN"),
  ];

  const url = await listen(app);
  async function connect({ secret }: Token) {
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await mcp.connect(
      transport === "stdio"
        ? new StdioClientTransport({
            command: process.execPath,
            args: [cli, "mcp"],
            env: { RESOLAY_URL: url, RESOLAY_TOKEN: secret },
            stderr: "pipe",
          })
        : new StreamableHTTPClientTransport(new URL(transport, url), {
            requestInit: { headers: { authorization: `Bearer ${secret}` } },
          }),
    );
    onTestFinished(() => mcp.close());
    return mcp;
  }
  const rest = (as: Token, uri: string) =>
    send(app, "GET", uri.replace("resolay://", "/api/v1/"), {
      as,
      ...(transport === "stdio"
        ? { headers: { "Resolay-Client": "mcp" } }
        : { mcpEndpoint: transport }),
    });
  return {
    workspace,
    mia,
    coder,
    eng,
    shared,
    own,
    openView,
    hidden,
    add,
    connect,
    rest,
  };
}

async function walk(mcp: Client, start?: string) {
  const pages: string[][] = [];
  let cursor = start;
  do {
    const page = await mcp.listResources(cursor ? { cursor } : {});
    pages.push(page.resources.map(({ uri }) => uri));
    cursor = page.nextCursor;
  } while (cursor);
  return pages;
}

const refusalOf = (request: Promise<unknown>) =>
  request.then(
    () => expect.unreachable("The request was answered."),
    ({ code, message, data }: McpError) => ({ code, message, data }),
  );

async function expectMissing(mcp: Client, uris: string[]) {
  for (const uri of [...unknownUris, ...uris])
    expect(await refusalOf(mcp.readResource({ uri })), uri).toEqual({
      code: -32002,
      message: expect.stringMatching(/: Resource not found$/),
      data: undefined,
    });
}

test.each(transports)(
  "resources over %s match REST for a member, an agent and an admin key",
  { timeout: 30_000 },
  async (transport) => {
    const w = await world(transport);
    const { workspace, mia, coder, shared, own, hidden } = w;
    const { app, admin } = workspace;
    const items = [shared.view, shared.all, shared.project];
    const forOthers = [...items, shared.team];
    const forMia = [own.view, shared.view, own.all, ...forOthers.slice(1)];
    const adminScopes = [...scopesHeldBy("admin")];
    for (const uri of [w.openView, teamUri("OPEN")]) {
      const path = uri.replace("resolay://", "/api/v1/");
      const visit = await send(app, "GET", path, { as: mia.credentials });
      expect(visit.status).toBe(200);
    }

    for (const [as, visible, others] of [
      [await personalToken(workspace, mia.credentials, ["read"]), forMia, []],
      [await agentToken(workspace, coder), forOthers, Object.values(own)],
      [
        await personalToken(workspace, admin, adminScopes),
        [...items, teamUri("ACM"), shared.team],
        Object.values(own),
      ],
    ] satisfies [Token, string[], string[]][]) {
      const mcp = await w.connect(as);
      expect(mcp.getServerCapabilities()).toEqual({
        resources: {},
        tools: { listChanged: true },
      });
      const mimeType = "application/json";
      const listed = (await walk(mcp)).flat();
      expect(listed).toEqual(visible);
      const fromRest: string[] = [];
      for (const kind of [...kinds, "teams"]) {
        const { body } = await w.rest(as, `resolay://${kind}`);
        const { data } = body as { data: { id: string; key?: string }[] };
        for (const { id, key = id } of data)
          fromRest.push(`resolay://${kind}/${key}`);
      }
      expect(listed).toEqual(fromRest);
      for (const [name, query, uri] of [
        ["list_teams", {}, "resolay://teams"],
        ["get_team", { query: "ENG" }, shared.team],
      ] as const) {
        const tool = await mcp.callTool({ name, arguments: query });
        const { body } = await w.rest(as, uri);
        expect(tool.structuredContent).toEqual(body);
      }
      for (const uri of listed) {
        const { status, text } = await w.rest(as, uri);
        expect(status).toBe(200);
        expect((await mcp.readResource({ uri })).contents).toEqual([
          { uri, mimeType, text },
        ]);
        if (uri === shared.all)
          expect(JSON.parse(text).display).toMatchObject(byProject);
      }

      await expectMissing(mcp, [...hidden, ...others]);
      for (const uri of [...hidden, ...others])
        expect((await w.rest(as, uri)).status, uri).toBe(404);
    }
  },
);

test.each(transports)(
  "resources over %s disappear with the team membership that showed them",
  { timeout: 30_000 },
  async (transport) => {
    const { workspace, mia, shared, own, connect } = await world(transport);
    const as = await personalToken(workspace, mia.credentials, ["read"]);
    const mcp = await connect(as);
    const gone = [shared.view, own.view, shared.project, shared.team];
    expect((await walk(mcp)).flat()).toEqual(expect.arrayContaining(gone));
    const membership = `/api/v1/teams/ENG/members/${mia.id}`;
    await act(workspace, workspace.admin, "DELETE", membership);
    expect((await walk(mcp)).flat()).toEqual([own.all, shared.all]);
    await expectMissing(mcp, gone);
  },
);

test.each(transports)(
  "resources over %s need the read scope",
  { timeout: 30_000 },
  async (transport) => {
    const { workspace, mia, shared, connect, rest } = await world(transport);
    const as = await personalToken(workspace, mia.credentials, [
      "comments:write",
    ]);
    const mcp = await connect(as);
    const { status, body: data } = await rest(as, shared.view);
    expect(status).toBe(403);
    const refused = { code: -32603, data };
    for (const page of [{}, { cursor: "teams." }])
      expect(await refusalOf(mcp.listResources(page))).toMatchObject(refused);
    for (const uri of Object.values(shared))
      expect(await refusalOf(mcp.readResource({ uri }))).toMatchObject(refused);
  },
);

test.each(transports)(
  "resource pages over %s keep every view when one is created in between",
  { timeout: 30_000 },
  async (transport) => {
    const w = await world(transport);
    const { workspace, mia, eng, shared, own } = w;
    const many: string[] = [];
    while (many.length < 51)
      many.unshift(await w.add("views", mia, { teamId: eng.id }));
    const mcp = await w.connect(
      await personalToken(workspace, mia.credentials, ["read"]),
    );
    const first = await mcp.listResources();
    const added = await w.add("views", mia, { teamId: eng.id });
    const later = await walk(mcp, first.nextCursor);
    const pages = [first.resources.map(({ uri }) => uri), ...later];
    expect(pages.map(({ length }) => length)).toEqual([50, 3, 2, 1, 1]);
    const team = [...many, own.view, shared.view];
    const rest = [own.all, shared.all, shared.project, shared.team];
    expect(pages.flat()).toEqual([...team, ...rest]);
    expect((await walk(mcp)).flat()).toEqual([added, ...team, ...rest]);
  },
);

test.each(transports)(
  "Team pages over %s name every Team once when one is created in between",
  { timeout: 30_000 },
  async (transport) => {
    const { workspace, mia, connect } = await world(transport);
    const keys = ["ENG"];
    const create = async (key: string) => {
      await createProject(workspace, mia.credentials, key);
      keys.push(key);
    };
    while (keys.length < 51) await create(`T${keys.length}`);
    const mcp = await connect(
      await personalToken(workspace, mia.credentials, ["read"]),
    );
    const first = await mcp.listResources({ cursor: "teams." });
    await create("LATER");
    const later = await walk(mcp, first.nextCursor);
    const pages = [first.resources.map(({ uri }) => uri), ...later];
    expect(pages.map(({ length }) => length)).toEqual([50, 2]);
    expect(pages.flat()).toEqual(keys.map(teamUri));
  },
);

test.each(transports)(
  "a renamed Team over %s is listed by its new key and read by either key",
  { timeout: 30_000 },
  async (transport) => {
    const { workspace, coder, shared, connect, rest } = await world(transport);
    const as = await agentToken(workspace, coder);
    const mcp = await connect(as);
    const before = (await rest(as, shared.team)).body as { id: string };
    const key = "CORE";
    await act(workspace, workspace.admin, "PATCH", "/api/v1/teams/ENG", {
      key,
    });
    expect((await walk(mcp)).at(-1)).toEqual([teamUri(key)]);
    const { body, text } = await rest(as, teamUri(key));
    expect(body).toEqual({ ...before, key });
    for (const uri of [shared.team, teamUri(key)])
      expect((await mcp.readResource({ uri })).contents).toMatchObject([
        { uri, text },
      ]);
  },
);

test.each(transports)(
  "every resource template over %s answers like its tool, and nothing without access",
  { timeout: 60_000 },
  async (transport) => {
    const w = await planningWorld();
    const { workspace, mia, miaId, home, docs, tasks } = w;
    const { app } = workspace;
    const url = await listen(app);
    const connect = async (as: Credentials) => {
      const { secret } = await personalToken(workspace, as, ["read"]);
      return clientsOf(url, secret, "initiative").connect(transport);
    };
    const add = async (path: string, body: object) => {
      const list = await send(app, "GET", path, { as: mia });
      const sent = await send(app, "POST", path, {
        as: mia,
        body,
        headers: {
          "Idempotency-Key": randomUUID(),
          "If-Match": (list.body as { etag: string }).etag,
        },
      });
      expect(sent.status, sent.text).toBe(201);
      return (sent.body as { id: string }).id;
    };
    const of = `/api/v1/outcomes/${home}`;
    const initiativeId = await add(`${of}/initiatives`, w.body);
    const milestoneId = await add(`${of}/milestones`, {
      name: "Beta",
      targetOn: "2027-02-28",
      taskIds: [tasks.sign],
    });
    const commitmentId = await add(`${of}/commitments`, { text: "Keep it." });
    await commentOn(workspace, mia, tasks.sign, "Synthetic");
    const mcp = await connect(mia);
    const statuses = await toolAnswer(mcp, "list_task_statuses", {
      team: "ENG",
    });
    const [status] = (statuses as { data: { id: string }[] }).data;
    const initiative = { initiativeId };
    const milestone = { milestoneId };
    const project = { outcomeId: home };
    const team = { team: "ENG" };
    const readable: [path: string, tool: string, args: object][] = [
      ["outcomes", "list_outcomes", {}],
      ["outcomes/{id}", "get_outcome", { id: home }],
      ["outcomes/{id}/updates", "list_outcome_updates", project],
      ["outcomes/{id}/initiatives", "list_initiatives", project],
      ["outcomes/{id}/milestones", "list_milestones", project],
      ["outcomes/{id}/commitments", "list_commitments", project],
      [
        "outcomes/{id}/commitments/{commitmentId}",
        "get_commitment",
        { ...project, commitmentId },
      ],
      ["initiatives/{id}", "get_initiative", { id: initiativeId }],
      ["initiatives/{id}/tasks", "list_initiative_tasks", initiative],
      [
        "initiatives/{id}/tasks/{taskId}",
        "get_initiative_task",
        { ...initiative, taskId: tasks.sign },
      ],
      ["initiatives/{id}/outcomes", "list_initiative_outcomes", initiative],
      [
        "initiatives/{id}/outcomes/{outcomeId}",
        "get_initiative_outcome",
        { ...initiative, outcomeId: docs },
      ],
      ["milestones/{id}", "get_milestone", { id: milestoneId }],
      ["milestones/{id}/tasks", "list_milestone_tasks", milestone],
      [
        "milestones/{id}/tasks/{taskId}",
        "get_milestone_task",
        { ...milestone, taskId: tasks.sign },
      ],
      ["tasks", "list_tasks", {}],
      ["tasks?q=mail+send", "list_tasks", { q: "mail send" }],
      ["tasks?q=mail%20send", "list_tasks", { q: "mail send" }],
      ["tasks/{id}", "get_task", { id: tasks.sign }],
      ["tasks/{id}/comments", "list_comments", { taskId: tasks.sign }],
      ["teams", "list_teams", {}],
      ["teams", "list_projects", {}],
      ["teams/{key}", "get_team", { query: "ENG" }],
      ["teams/{key}", "get_project", { query: "ENG" }],
      ["teams/{key}/templates", "list_templates", team],
      ["teams/{key}/statuses", "list_task_statuses", team],
      [
        "teams/{key}/statuses/{statusId}",
        "get_task_status",
        { ...team, id: status?.id },
      ],
      ["views", "list_views", {}],
      ["labels", "list_task_labels", {}],
      ["users", "list_users", {}],
      ["users/{id}", "get_user", { query: miaId }],
      ["workspace", "get_workspace", {}],
    ];
    const uriOf = (path: string, args: object) => {
      const values = Object.values(args);
      return `resolay://${path.replace(/\{\w+\}/g, () => String(values.shift()))}`;
    };
    for (const [path, tool, args] of readable) {
      const uri = uriOf(path, args);
      expect(await resourceAnswer(mcp, uri), uri).toEqual(
        await toolAnswer(mcp, tool, args),
      );
    }
    const { resourceTemplates } = await mcp.listResourceTemplates();
    expect(new Set(resourceTemplates.map((each) => each.uriTemplate))).toEqual(
      new Set(
        [
          ...readable.map(([path]) => path.replace(/\?.*/, "")),
          "views/{id}",
          "workspace-views/{id}",
        ].map((path) => `resolay://${path}`),
      ),
    );

    const first = await resourceAnswer(mcp, "resolay://tasks?limit=1");
    const page = { limit: 1, cursor: first.nextCursor as string };
    const second = await resourceAnswer(
      mcp,
      `resolay://tasks?limit=1&cursor=${encodeURIComponent(page.cursor)}`,
    );
    expect(second).toEqual(await toolAnswer(mcp, "list_tasks", page));
    expect(second.data[0].id).not.toBe(first.data[0].id);
    const required = `resolay://initiatives/${initiativeId}/tasks`;
    for (const query of ["bucket=nope", "nope=1", "limit=0", "cursor=nope"]) {
      const uri = `${required}?${query}`;
      const { code } = await refusalOf(mcp.readResource({ uri }));
      expect(code, query).toBe(-32602);
    }

    const outsider = await person(workspace, "oz");
    await expectMissing(await connect(outsider.credentials), [
      `${required}?limit=1`,
      ...readable
        .filter(([path]) => path.includes("{") && path !== "users/{id}")
        .map(([path, , args]) => uriOf(path, args)),
    ]);
  },
);
