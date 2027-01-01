import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Initiative,
  InitiativeList,
  InitiativeTask,
  openApiDocument,
  RequiredWorkPage,
  replayNotice,
  requiredWorkPagesNotice,
  visibleWorkNotice,
} from "@resolay/schema";
import { expect, onTestFinished, test, vi } from "vitest";
import { appFor, listen, publicUrl, send } from "./client.ts";
import { personalToken, setUpWorkspace } from "./fixtures.ts";
import { initiativeOf, planningWorld } from "./initiative-fixtures.ts";
import {
  at,
  clientsOf,
  resourceAnswer,
  source,
  toolAnswer,
} from "./planning-clients.ts";
import { refused } from "./task-fixtures.ts";

const scopes = ["read", "tasks:write"];

test("REST, the CLI, the MCP tools and the MCP resources give the same initiatives", {
  timeout: 60_000,
}, async () => {
  const w = await planningWorld();
  const as = await personalToken(w.workspace, w.mia, scopes);
  const { cli, connect } = clientsOf(
    await listen(w.workspace.app),
    as.secret,
    "initiative",
  );
  const [stdio, http, readonly] = await Promise.all([
    connect("stdio"),
    connect("/mcp"),
    connect("/mcp/readonly"),
  ]);
  const inHome = ["--project", w.home];
  const empty = InitiativeList.parse(await cli(["list", ...inHome]));
  const create = () =>
    cli(
      [
        ...["create", ...inHome],
        ...["--idempotency-key", "from-cli", "--if-match", empty.etag],
      ],
      w.body,
    );
  const created = await create();
  const byCli = Initiative.parse(created);
  expect(created).toEqual(byCli);
  expect(await create()).toEqual({ ...byCli, notice: replayNotice });
  const call = {
    outcomeId: w.home,
    ...w.body,
    name: "From a tool",
    idempotencyKey: "from-tool",
    ifMatch: await w.setTag(w.mia),
  };
  const saved = await toolAnswer(stdio, "save_initiative", call);
  const byTool = Initiative.parse(saved);
  expect(saved).toEqual(byTool);
  expect(await toolAnswer(http, "save_initiative", call)).toEqual({
    ...byTool,
    notice: replayNotice,
  });
  expect(await w.count()).toBe(2);

  const list = (await w.list(as)).body;
  expect(list).toMatchObject({ data: [byTool, byCli] });
  expect(await cli(["list", ...inHome])).toEqual(list);
  expect(await cli(["get", byCli.id])).toEqual(byCli);
  expect(initiativeOf(await w.get(as, byCli.id), 200)).toEqual(byCli);
  for (const mcp of [stdio, http, readonly]) {
    expect(
      await toolAnswer(mcp, "list_initiatives", { outcomeId: w.home }),
    ).toEqual(list);
    expect(await toolAnswer(mcp, "get_initiative", { id: byCli.id })).toEqual(
      byCli,
    );
    expect(
      await resourceAnswer(mcp, `resolay://outcomes/${w.home}/initiatives`),
    ).toEqual(list);
    expect(
      await resourceAnswer(mcp, `resolay://initiatives/${byCli.id}`),
    ).toEqual(byCli);
  }
});

test("REST, the CLI, the MCP tool and the MCP resource give the same tasks and counts", {
  timeout: 60_000,
}, async () => {
  const w = await planningWorld();
  const as = await personalToken(w.workspace, w.mia, ["read"]);
  const { id } = initiativeOf(
    await w.create(w.mia, await w.setTag(w.mia), "key"),
    201,
  );
  await w.workspace.pool.query(
    "update required_task set included = false where task_id = $1",
    [w.tasks.mail],
  );
  const { cli, connect } = clientsOf(
    await listen(w.workspace.app),
    as.secret,
    "initiative",
  );
  const clients = await Promise.all([
    connect("stdio"),
    connect("/mcp"),
    connect("/mcp/readonly"),
  ]);
  const path = `/api/v1/initiatives/${id}/tasks`;
  const rest = async (query = "") =>
    RequiredWorkPage.parse(
      (await send(w.workspace.app, "GET", path + query, { as })).body,
    );
  const filters = { bucket: "initial", teamId: w.eng.id, outcomeId: w.home };
  const narrow = await rest(`?${new URLSearchParams(filters)}&limit=1`);
  expect(narrow.data).toMatchObject([{ id: w.tasks.mail, included: false }]);
  const cursor = narrow.nextCursor ?? "";
  const last = await rest(`?${new URLSearchParams({ ...filters, cursor })}`);
  expect(last).toMatchObject({
    data: [{ id: w.tasks.sign }],
    nextCursor: null,
    counts: narrow.counts,
  });
  const narrowed = [
    ...["tasks", id, "--bucket", "initial", "--team", w.eng.id],
    ...["--project", w.home],
  ];
  expect(await cli([...narrowed, "--limit", "1"])).toEqual(narrow);
  expect(await cli([...narrowed, "--cursor", cursor])).toEqual(last);
  const all = await rest();
  expect(all).toMatchObject({
    notice: visibleWorkNotice,
    data: [{ id: w.tasks.sign }],
  });
  expect(await cli(["tasks", id])).toEqual(all);
  for (const mcp of clients) {
    const tool = (input: object) =>
      toolAnswer(mcp, "list_initiative_tasks", { initiativeId: id, ...input });
    expect(await tool({ ...filters, limit: 1 })).toEqual(narrow);
    expect(await tool({ ...filters, cursor })).toEqual(last);
    const uri = `resolay://initiatives/${id}/tasks`;
    expect(await resourceAnswer(mcp, uri)).toEqual(all);
    const [tools, resources] = await Promise.all([
      mcp.listTools(),
      mcp.listResourceTemplates(),
    ]);
    for (const described of [
      tools.tools.find(({ name }) => name === "list_initiative_tasks"),
      resources.resourceTemplates.find(({ uriTemplate }) =>
        uriTemplate.endsWith("{id}/tasks"),
      ),
    ]) {
      expect(described?.description).toContain(visibleWorkNotice);
      expect(described?.description).toContain(requiredWorkPagesNotice);
    }
  }
});

test("REST, the CLI and the MCP tools change and give the same task of an initiative", {
  timeout: 60_000,
}, async () => {
  const w = await planningWorld();
  const as = await personalToken(w.workspace, w.mia, scopes);
  const { id } = initiativeOf(
    await w.create(w.mia, await w.setTag(w.mia), "key"),
    201,
  );
  const taskId = w.tasks.mail;
  const { cli, connect } = clientsOf(
    await listen(w.workspace.app),
    as.secret,
    "initiative",
  );
  const [stdio, http] = await Promise.all([connect("stdio"), connect("/mcp")]);
  const target = { initiativeId: id, taskId };
  const agreed = async () => {
    const path = `/api/v1/initiatives/${id}/tasks/${taskId}`;
    const { body } = await send(w.workspace.app, "GET", path, { as });
    expect(await cli(["task", id, taskId])).toEqual(body);
    for (const mcp of [stdio, http])
      expect(await toolAnswer(mcp, "get_initiative_task", target)).toEqual(
        body,
      );
    return InitiativeTask.parse(body);
  };
  const first = await agreed();
  const byCli = ["--idempotency-key", "cli", "--if-match", first.etag];
  const exclude = () => cli(["exclude", id, taskId, ...byCli]);
  const excluded = await exclude();
  expect(excluded).toEqual({ ...(await agreed()), included: false });
  const replayed = { notice: replayNotice };
  expect(await exclude()).toEqual({ ...Object(excluded), ...replayed });
  const ifMatch = InitiativeTask.parse(excluded).etag;
  const change = { included: true, idempotencyKey: "tool", ifMatch };
  const call = { ...target, ...change };
  const restored = await toolAnswer(stdio, "save_initiative_task", call);
  expect(restored).toEqual({ ...first, etag: (await agreed()).etag });
  const again = await toolAnswer(http, "save_initiative_task", call);
  expect(again).toEqual({ ...Object(restored), ...replayed });
});

test("REST, the CLI and MCP edit an initiative with the same result", {
  timeout: 60_000,
}, async () => {
  const w = await planningWorld();
  const as = await personalToken(w.workspace, w.mia, scopes);
  const { cli, connect } = clientsOf(
    await listen(w.workspace.app),
    as.secret,
    "initiative",
  );
  const [stdio, http] = await Promise.all([connect("stdio"), connect("/mcp")]);
  const created = await w.create(as, await w.setTag(as), "creation");
  const item = initiativeOf(created, 201);
  const update = () =>
    cli(
      [
        ...["update", item.id],
        ...["--idempotency-key", "from-cli", "--if-match", item.etag],
      ],
      { name: "From the CLI" },
    );
  const byCli = Initiative.parse(await update());
  expect(byCli).toEqual({ ...item, name: "From the CLI", etag: byCli.etag });
  expect(await update()).toEqual({ ...byCli, notice: replayNotice });
  const call = {
    id: item.id,
    goal: "From a tool",
    idempotencyKey: "from-tool",
    ifMatch: byCli.etag,
  };
  const saved = await toolAnswer(stdio, "save_initiative", call);
  const byTool = Initiative.parse(saved);
  expect(saved).toEqual({ ...byCli, goal: "From a tool", etag: byTool.etag });
  expect(await toolAnswer(http, "save_initiative", call)).toEqual({
    ...byTool,
    notice: replayNotice,
  });
  const change = { targetOn: "2027-04-30" };
  const byRest = initiativeOf(await w.edit(as, byTool, change), 200);
  expect(byRest).toEqual({ ...byTool, ...change, etag: byRest.etag });
  expect(await cli(["get", item.id])).toEqual(byRest);
  expect(await toolAnswer(http, "get_initiative", { id: item.id })).toEqual(
    byRest,
  );
});

test("REST, the CLI and MCP withdraw, list and reinstate an initiative with the same result", {
  timeout: 60_000,
}, async () => {
  const w = await planningWorld();
  const as = await personalToken(w.workspace, w.mia, scopes);
  const { cli, connect } = clientsOf(
    await listen(w.workspace.app),
    as.secret,
    "initiative",
  );
  const [stdio, http] = await Promise.all([connect("stdio"), connect("/mcp")]);
  const created = await w.create(as, await w.setTag(as), "creation");
  const item = initiativeOf(created, 201);
  const agreed = async (withdrawn: boolean) => {
    const path = `${w.path()}?withdrawn=${withdrawn}`;
    const { body } = await send(w.workspace.app, "GET", path, { as });
    const only = withdrawn ? ["--withdrawn"] : [];
    expect(await cli(["list", "--project", w.home, ...only])).toEqual(body);
    const input = { outcomeId: w.home, withdrawn };
    for (const mcp of [stdio, http])
      expect(await toolAnswer(mcp, "list_initiatives", input)).toEqual(body);
    return InitiativeList.parse(body).data;
  };
  const headers = ["--idempotency-key", "cli", "--if-match", item.etag];
  const gone = Initiative.parse(
    await cli(["update", item.id, ...headers], { withdrawn: true }),
  );
  expect(gone).toEqual({ ...item, withdrawn: true, etag: gone.etag });
  expect(await agreed(false)).toEqual([]);
  expect(await agreed(true)).toEqual([gone]);
  const back = await toolAnswer(http, "save_initiative", {
    ...{ id: item.id, withdrawn: false },
    ...{ idempotencyKey: "tool", ifMatch: gone.etag },
  });
  const [active] = await agreed(false);
  expect(back).toEqual(active);
  expect(active).toEqual({ ...item, etag: active?.etag });
  expect(await agreed(true)).toEqual([]);
});

async function startServer(databaseUrl: string) {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  const child = spawn(
    process.execPath,
    [source, at("../src/cli/main.ts"), "serve"],
    {
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        DATABASE_URL: databaseUrl,
        PORT: String(port),
        RESOLAY_PUBLIC_URL: publicUrl.href,
        RESOLAY_ROLE: "api",
        RESOLAY_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
      },
    },
  );
  const exited = once(child, "exit");
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  await vi.waitFor(() => expect(stdout).toContain("Listening on port"), 20_000);
  return `http://127.0.0.1:${port}`;
}

test("the server that serve starts creates and lists initiatives", {
  timeout: 60_000,
}, async () => {
  const w = await planningWorld();
  const as = await personalToken(w.workspace, w.mia, scopes);
  const { cli } = clientsOf(
    await startServer(w.workspace.url),
    as.secret,
    "initiative",
  );
  const list = async () =>
    InitiativeList.parse(await cli(["list", "--project", w.home]));
  const { etag } = await list();
  const created = await cli(
    [
      ...["create", "--project", w.home],
      ...["--idempotency-key", "open", "--if-match", etag],
    ],
    w.body,
  );
  expect((await list()).data).toEqual([Initiative.parse(created)]);
});

test("an app with planning closed refuses every planning operation", {
  timeout: 60_000,
}, async () => {
  const workspace = await setUpWorkspace();
  const as = await personalToken(workspace, workspace.admin, scopes);
  const narrow = await personalToken(workspace, workspace.admin, [
    "comments:write",
  ]);
  const app = appFor(workspace, { planning: "closed" });
  const operations = Object.entries(openApiDocument().paths ?? {}).flatMap(
    ([path, item]) =>
      (["get", "post", "put", "patch", "delete"] as const).flatMap((method) => {
        const operation = item[method];
        return operation?.tags?.includes("Planning")
          ? [{ method: method.toUpperCase(), path, ...operation }]
          : [];
      }),
  );
  expect(operations.map(({ operationId }) => operationId)).toContain(
    "createInitiative",
  );
  for (const { method, path } of operations) {
    const malformed = method === "GET" ? {} : { body: { unknown: true } };
    const ask = (options: object) =>
      send(app, method, path, { ...malformed, ...options });
    refused(await ask({}), "unauthenticated");
    refused(await ask({ as: narrow }), "forbidden");
    refused(await ask({ as }), "planning-suspended");
  }

  const { cli } = clientsOf(await listen(app), as.secret, "initiative");
  const id = "00000000-0000-7000-8000-000000000000";
  const failure = await cli(
    [
      ...["create", "--project", id],
      ...["--idempotency-key", "closed", "--if-match", '"a.b"'],
    ],
    {
      name: "Pilot",
      goal: "Open",
      ownerId: id,
      targetOn: "2027-03-31",
      taskIds: [id],
    },
  );
  expect(failure).toMatchObject({ status: 503 });
  expect(failure).not.toHaveProperty("result");
});
