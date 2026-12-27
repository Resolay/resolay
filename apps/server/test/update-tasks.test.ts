import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "@resolay/mcp";
import type { Task } from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { expect, onTestFinished, test } from "vitest";
import { requestsPerHour } from "../src/http/rate-limit.ts";
import { appFor, listen, publicUrl, type TestApp } from "./client.ts";
import {
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import {
  eventsAfter,
  lastSeq,
  newTask,
  patchTask,
  person,
  readTask,
  statusIdOf,
} from "./task-fixtures.ts";

type Item = {
  id: string;
  statusId?: string;
  ifMatch?: number;
  comment?: string;
};
type Step = { result: string; version?: number; commentId?: string };
type Answer = { items: { id: string; status?: Step; comment?: Step }[] };

const everyScope = ["read", "tasks:write", "comments:write"];
const transports = ["stdio", "http"] as const;

async function crew() {
  const workspace = await setUpWorkspace();
  const mia = await person(workspace, "mia");
  const teams: { id: string; done: string }[] = [];
  for (const key of ["ENG", "OPS"]) {
    const { id } = await createProject(workspace, workspace.admin, key);
    await setMember(workspace, key, mia.id);
    teams.push({ id, done: await statusIdOf(workspace, key, "completed") });
  }
  const tokenWith = (scopes: string[]) =>
    personalToken(workspace, mia.credentials, scopes);
  const token = await tokenWith(everyScope);
  const tasks = (count: number) =>
    Promise.all(
      Array.from({ length: count }, async (_, index) => {
        const team = teams[index % 2];
        if (!team) throw new Error("No team");
        const task = await newTask(workspace, mia.credentials, {
          projectId: team.id,
          title: `Task ${index}`,
        });
        return { task, done: team.done };
      }),
    );
  return { workspace, mia, teams, tokenWith, token, tasks };
}

type Crew = Awaited<ReturnType<typeof crew>>;

const both = ({ task, done }: { task: Task; done: string }): Item => ({
  id: task.id,
  statusId: done,
  ifMatch: task.version,
  comment: "Shipped in web 42.",
});

async function connected(
  transport: InMemoryTransport | StreamableHTTPClientTransport,
) {
  const mcp = new Client({ name: "test", version: "0.0.0" });
  await mcp.connect(transport);
  onTestFinished(() => mcp.close());
  return mcp;
}

type Send = () => Promise<Response>;

async function overStdio(
  app: TestApp,
  secret: string,
  around: (request: Request, send: Send) => Promise<Response> = (_, send) =>
    send(),
) {
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  const client = createClient({
    baseUrl: publicUrl.origin,
    token: secret,
    headers: { "resolay-client": "mcp" },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      return around(request, async () => app.fetch(request));
    },
  });
  await createMcpServer(client).connect(theirs);
  return connected(mine);
}

async function over(
  transport: (typeof transports)[number],
  app: TestApp,
  secret: string,
) {
  return transport === "stdio"
    ? overStdio(app, secret)
    : connected(
        new StreamableHTTPClientTransport(new URL("/mcp", await listen(app)), {
          requestInit: { headers: { authorization: `Bearer ${secret}` } },
        }),
      );
}

async function call(mcp: Client, idempotencyKey: string, items: Item[]) {
  return (await mcp.callTool({
    name: "update_tasks",
    arguments: { idempotencyKey, items },
  })) as CallToolResult;
}

async function update(mcp: Client, idempotencyKey: string, items: Item[]) {
  const result = await call(mcp, idempotencyKey, items);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return (result.structuredContent as Answer).items;
}

async function writesSince({ workspace }: Crew, seq: number) {
  const events = await eventsAfter(workspace, seq, "task.*,comment.*");
  const count = (type: string) =>
    events.filter((event) => event.type === type).length;
  return {
    updates: count("task.updated"),
    comments: count("comment.created"),
  };
}

test("update_tasks takes 1 to 50 distinct tasks and makes no request for any other input", async () => {
  const team = await crew();
  let requests = 0;
  const mcp = await overStdio(
    team.workspace.app,
    team.token.secret,
    (_, send) => {
      requests += 1;
      return send();
    },
  );
  const id = randomUUID();
  const comment = "Checked.";
  const many = (count: number) =>
    Array.from({ length: count }, () => ({ id: randomUUID(), comment }));
  for (const [key, items] of [
    ["none", []],
    ["51", many(51)],
    [
      "repeated",
      [
        { id, comment },
        { id: id.toUpperCase(), comment },
      ],
    ],
    [
      "repeated identifier",
      [
        { id: "ENG-1", comment },
        { id: "eng-1", comment },
      ],
    ],
    ["no reference", [{ id: "ENG", comment }]],
    ["empty item", [{ id }]],
    ["version alone", [{ id, comment, ifMatch: 1 }]],
    ["blank comment", [{ id, comment: "  " }]],
    ["long comment", [{ id, comment: "x".repeat(501) }]],
    ["", many(1)],
    ["k".repeat(256), many(1)],
  ] as [string, Item[]][])
    expect((await call(mcp, key, items)).isError, key).toBe(true);
  expect(requests).toBe(0);

  const [only] = await team.tasks(1);
  if (!only) throw new Error("No task");
  expect(await update(mcp, "k".repeat(255), [both(only)])).toEqual([
    {
      id: only.task.id,
      status: { result: "done", version: only.task.version + 1 },
      comment: { result: "done", commentId: expect.any(String) },
    },
  ]);
});

test("49 of 50 tasks in two teams are saved when one version is old, at most three at once, and the same call again in another order writes nothing", {
  timeout: 20_000,
}, async () => {
  const team = await crew();
  let open = 0;
  let most = 0;
  const mcp = await overStdio(
    team.workspace.app,
    team.token.secret,
    async (_, send) => {
      open += 1;
      most = Math.max(most, open);
      return send().finally(() => {
        open -= 1;
      });
    },
  );
  const tasks = await team.tasks(50);
  const items = tasks.map(both);
  const stale = tasks[20]?.task;
  if (!stale) throw new Error("No task");
  await patchTask(team.workspace, team.mia.credentials, stale.id, {
    title: "Renamed",
  });
  const start = await lastSeq(team.workspace);
  const first = await update(mcp, "release", items);
  expect(first.map(({ id }) => id)).toEqual(items.map(({ id }) => id));
  expect(first[20]).toEqual({
    id: stale.id,
    status: {
      result: "refused",
      code: "precondition-failed",
      reason: "The task changed since the version in If-Match",
      version: stale.version + 1,
    },
    comment: { result: "skipped", reason: expect.any(String) },
  });
  const good = first.filter((_, index) => index !== 20);
  expect(new Set(good.map(({ status }) => status?.result))).toEqual(
    new Set(["done"]),
  );
  expect(new Set(good.map(({ comment }) => comment?.result))).toEqual(
    new Set(["done"]),
  );
  expect(most).toBe(3);
  const written = { updates: 49, comments: 49 };
  expect(await writesSince(team, start)).toEqual(written);

  expect(await update(mcp, "release", items.slice(10).reverse())).toEqual(
    first.slice(10).reverse(),
  );
  expect(await writesSince(team, start)).toEqual(written);
});

test("a status that the task already has is unchanged, and its comment is still posted", async () => {
  const team = await crew();
  const [first] = await team.tasks(1);
  if (!first) throw new Error("No task");
  const mcp = await overStdio(team.workspace.app, team.token.secret);
  const { id, statusId, version } = first.task;
  expect(
    await update(mcp, "same", [
      { id, statusId, ifMatch: version, comment: "Looked again." },
    ]),
  ).toEqual([
    {
      id,
      status: { result: "unchanged", version },
      comment: { result: "done", commentId: expect.any(String) },
    },
  ]);
});

test.each([
  ["PATCH", "is thrown away", null],
  ["PATCH", "is replaced by a 502", 502],
  ["POST", "is thrown away", null],
  ["POST", "is replaced by a 502", 502],
] as const)(
  "when the answer to the %s %s, the step is unknown and the same call again finishes it with one history entry and one comment",
  async (method, _, status) => {
    const team = await crew();
    let lose = true;
    const mcp = await overStdio(
      team.workspace.app,
      team.token.secret,
      async (request, send) => {
        const answer = await send();
        if (!lose || request.method !== method) return answer;
        if (status === null) throw new TypeError("fetch failed");
        return new Response(null, { status });
      },
    );
    const [first] = await team.tasks(1);
    if (!first) throw new Error("No task");
    const start = await lastSeq(team.workspace);
    const [lost] = await update(mcp, "lost", [both(first)]);
    expect([lost?.status?.result, lost?.comment?.result]).toEqual(
      method === "PATCH" ? ["unknown", "skipped"] : ["done", "unknown"],
    );
    expect(await writesSince(team, start)).toEqual({
      updates: 1,
      comments: method === "PATCH" ? 0 : 1,
    });
    lose = false;
    const [again] = await update(mcp, "lost", [both(first)]);
    expect(again).toMatchObject({
      status: { result: "done", version: first.task.version + 1 },
      comment: { result: "done" },
    });
    expect(await writesSince(team, start)).toEqual({ updates: 1, comments: 1 });
  },
);

test("an identifier in upper or lower case names the same task and the same step", async () => {
  const team = await crew();
  const mcp = await overStdio(team.workspace.app, team.token.secret);
  const [first] = await team.tasks(1);
  if (!first) throw new Error("No task");
  const { identifier, version } = first.task;
  const start = await lastSeq(team.workspace);
  const upper = await update(mcp, "case", [{ ...both(first), id: identifier }]);
  expect(upper).toEqual([
    {
      id: identifier,
      status: { result: "done", version: version + 1 },
      comment: { result: "done", commentId: expect.any(String) },
    },
  ]);
  expect(
    await update(mcp, "case", [
      { ...both(first), id: identifier.toLowerCase() },
    ]),
  ).toEqual(upper);
  expect(await writesSince(team, start)).toEqual({ updates: 1, comments: 1 });
});

test("after a lost answer a status without ifMatch is not set again over a later change, and a task that moved to another team is still found by its first identifier", async () => {
  const team = await crew();
  const { workspace, mia, teams } = team;
  let lose = true;
  const mcp = await overStdio(
    workspace.app,
    team.token.secret,
    async (request, send) => {
      const answer = await send();
      if (lose && request.method === "PATCH")
        throw new TypeError("fetch failed");
      return answer;
    },
  );
  const [first] = await team.tasks(1);
  if (!first) throw new Error("No task");
  const { id, identifier, version } = first.task;
  const item = { id: identifier, statusId: first.done, comment: "Shipped." };
  const [lost] = await update(mcp, "moved", [item]);
  expect(lost).toMatchObject({
    status: { result: "unknown" },
    comment: { result: "skipped" },
  });
  lose = false;

  const open = await statusIdOf(workspace, "OPS", "started");
  const sent = await patchTask(workspace, mia.credentials, id, {
    projectId: teams[1]?.id,
    statusId: open,
  });
  expect(sent.status).toBe(200);
  const moved = await readTask(workspace, mia.credentials, id);
  expect(moved.identifier).toBe("OPS-1");
  const start = await lastSeq(workspace);
  const again = await update(mcp, "moved", [item]);
  expect(again).toEqual([
    {
      id: identifier,
      status: { result: "done", version: version + 1 },
      comment: { result: "done", commentId: expect.any(String) },
    },
  ]);
  expect(await update(mcp, "moved", [item])).toEqual(again);

  expect(
    await update(mcp, "moved", [{ ...item, id: moved.identifier }]),
  ).toMatchObject([
    {
      status: { result: "refused", code: "status-not-in-project" },
      comment: { result: "skipped" },
    },
  ]);
  expect(await writesSince(team, start)).toEqual({ updates: 0, comments: 1 });
  expect(await readTask(workspace, mia.credentials, id)).toMatchObject({
    statusId: open,
    version: moved.version,
  });
});

test("two calls with the same key at the same time save each step once", async () => {
  const team = await crew();
  const mcp = await overStdio(team.workspace.app, team.token.secret);
  const items = (await team.tasks(6)).map(both);
  const start = await lastSeq(team.workspace);
  await Promise.all([update(mcp, "twice", items), update(mcp, "twice", items)]);
  const last = await update(mcp, "twice", items);
  expect(last.map(({ comment }) => comment?.result)).toEqual(
    items.map(() => "done"),
  );
  expect(await writesSince(team, start)).toEqual({ updates: 6, comments: 6 });
});

test("at the request limit update_tasks starts nothing new and names what it left out, and the same call later finishes it", async () => {
  const team = await crew();
  let at = Date.now();
  const app = appFor(team.workspace, { now: () => new Date(at) });
  const items = (await team.tasks(8)).map(both);
  await team.workspace.pool.query(
    `INSERT INTO rate_limit_bucket (key, level, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET level = $2, updated_at = $3`,
    [`actor:${team.mia.id}`, requestsPerHour.human - 7, new Date(at)],
  );
  let requests = 0;
  const mcp = await overStdio(app, team.token.secret, (_, send) => {
    requests += 1;
    return send();
  });
  const start = await lastSeq(team.workspace);
  const steps = (await update(mcp, "limited", items)).flatMap((item) => [
    item.status,
    item.comment,
  ]);
  const count = (result: string) =>
    steps.filter((step) => step?.result === result).length;
  expect(count("done")).toBe(7);
  expect(count("refused")).toBeGreaterThan(0);
  expect(count("refused")).toBeLessThanOrEqual(3);
  expect(requests).toBe(7 + count("refused"));
  expect(count("skipped")).toBe(16 - requests);
  expect(steps.find((step) => step?.result === "refused")).toMatchObject({
    code: "rate-limited",
  });

  at += 3_600_000;
  const later = await update(mcp, "limited", items);
  for (const item of later)
    expect([item.status?.result, item.comment?.result]).toEqual([
      "done",
      "done",
    ]);
  expect(await writesSince(team, start)).toEqual({ updates: 8, comments: 8 });
});

test.each(transports)(
  "over %s each step needs its own scope, and a comment is never sent after a refused status",
  async (transport) => {
    const team = await crew();
    const { app } = team.workspace;
    const [first, second] = await team.tasks(2);
    if (!first || !second) throw new Error("No tasks");
    const start = await lastSeq(team.workspace);
    const forbidden = {
      result: "refused",
      code: "forbidden",
      reason: "Not allowed",
    };
    const tasksOnly = await team.tokenWith(["read", "tasks:write"]);
    expect(
      await update(await over(transport, app, tasksOnly.secret), "tasks", [
        both(first),
      ]),
    ).toEqual([
      {
        id: first.task.id,
        status: { result: "done", version: first.task.version + 1 },
        comment: forbidden,
      },
    ]);
    const commentsOnly = await team.tokenWith(["read", "comments:write"]);
    expect(
      await update(await over(transport, app, commentsOnly.secret), "words", [
        both(second),
        { id: first.task.id, comment: "Shipped." },
      ]),
    ).toEqual([
      {
        id: second.task.id,
        status: forbidden,
        comment: { result: "skipped", reason: expect.any(String) },
      },
      {
        id: first.task.id,
        comment: { result: "done", commentId: expect.any(String) },
      },
    ]);
    expect(await writesSince(team, start)).toEqual({ updates: 1, comments: 1 });
  },
);

test("/mcp answers 403 before update_tasks runs when the token has none of the scopes that the items need", async () => {
  const team = await crew();
  const { app } = team.workspace;
  const [first] = await team.tasks(1);
  if (!first) throw new Error("No task");
  const { id, version } = first.task;
  const status = { id, statusId: first.done, ifMatch: version };
  const comment = { id, comment: "Shipped." };
  for (const [scopes, items, answer] of [
    [["read"], [status], 403],
    [["read"], [comment], 403],
    [["read"], "malformed", 403],
    [["read", "tasks:write"], [comment], 403],
    [["read", "comments:write"], [status], 403],
    [["read", "comments:write"], [comment], 200],
  ] as const) {
    const sent = await postMcp(
      app,
      "/mcp",
      await team.tokenWith([...scopes]),
      toolCall("update_tasks", { idempotencyKey: "scopes", items }),
    );
    expect(sent.status, `${scopes} ${JSON.stringify(items)}`).toBe(answer);
    if (answer === 403)
      expect(sent.headers.get("www-authenticate")).toContain(
        'error="insufficient_scope"',
      );
  }
  expect(
    await readTask(team.workspace, team.mia.credentials, id),
  ).toMatchObject({ version });

  const readonly = await postMcp(
    app,
    "/mcp/readonly",
    team.token,
    toolCall("update_tasks", { idempotencyKey: "scopes", items: [status] }),
  );
  expect(await readonly.json()).toMatchObject({
    result: {
      isError: true,
      content: [{ text: expect.stringContaining("not found") }],
    },
  });
});

test.each(transports)(
  "over %s a task of a private team that the caller has not joined reads like a missing one",
  async (transport) => {
    const team = await crew();
    const { workspace } = team;
    const secret = await createProject(workspace, workspace.admin, "SEC");
    const hidden = await newTask(workspace, workspace.admin, {
      projectId: secret.id,
      title: "Hidden",
    });
    const statusId = await statusIdOf(workspace, "SEC", "completed");
    const mcp = await over(transport, workspace.app, team.token.secret);
    const [mine, theirs] = await update(
      mcp,
      "hidden",
      [randomUUID(), hidden.id].map((id) => ({
        id,
        statusId,
        ifMatch: hidden.version,
        comment: "Shipped.",
      })),
    );
    expect(theirs?.status).toMatchObject({
      result: "refused",
      code: "not-found",
    });
    expect({ ...theirs, id: "" }).toEqual({ ...mine, id: "" });
    expect(await readTask(workspace, workspace.admin, hidden.id)).toMatchObject(
      {
        version: hidden.version,
      },
    );
  },
);
