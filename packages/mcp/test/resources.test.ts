import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpError } from "@modelcontextprotocol/sdk/types.js";
import { createClient } from "@resolay/sdk";
import { expect, onTestFinished, test, vi } from "vitest";
import { createMcpServer } from "../src/index.ts";

const idOf = (n: number) =>
  `0190f6a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const at = "2027-01-01T00:00:00.000Z";

const workspaceView = (n: number, viewType = "allTasks") => ({
  id: idOf(n),
  ownerId: idOf(900),
  name: `Item ${n}`,
  shared: true,
  viewType,
  filter: [],
  display: {},
  timeZone: "UTC",
  missing: [],
  version: 1,
  createdAt: at,
  updatedAt: at,
  updatedById: idOf(900),
});
const teamView = (n: number, viewType?: string) => ({
  ...workspaceView(n, viewType),
  teamId: idOf(901),
});
const outcome = (n: number) => ({
  id: idOf(n),
  name: `Item ${n}`,
  description: "",
  state: "started",
  leadId: null,
  startOn: null,
  targetOn: null,
  leadTeamId: null,
  teams: [],
  taskCounts: {
    triage: 0,
    backlog: 0,
    unstarted: 0,
    started: 0,
    completed: 0,
    canceled: 0,
  },
  progress: null,
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
});

const team = (key: string, visibility = "private") => ({
  id: idOf(901),
  key,
  name: `Team ${key}`,
  description: null,
  agentGuidance: null,
  createdAt: at,
  visibility,
  myRole: "member",
});

const page = (data: object[], nextCursor: string | null = null) =>
  Response.json({ data, nextCursor });
const problem = (status: number, slug: string) =>
  Response.json(
    { type: `urn:resolay:problem:${slug}`, title: slug, status },
    { status, headers: { "content-type": "application/problem+json" } },
  );

async function connect(answers: Record<string, () => Response>) {
  const api = vi.fn<typeof fetch>(async (input) => {
    const answer = answers[String(input)];
    if (!answer) throw new Error(`Unexpected request ${input}`);
    return answer();
  });
  const mcp = await connectTo(api);
  return { mcp, requests: () => api.mock.calls.map(([url]) => String(url)) };
}

async function connectTo(api: typeof fetch, signal?: AbortSignal) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(
    createClient({ fetch: api }),
    signal ? { signal } : {},
  ).connect(serverSide);
  const mcp = new Client({ name: "reader", version: "1" });
  await mcp.connect(clientSide);
  onTestFinished(() => mcp.close());
  return mcp;
}

const refusalOf = (request: Promise<unknown>) =>
  request.then(
    () => expect.unreachable("The request was answered."),
    ({ code, message, data }: McpError) => ({ code, message, data }),
  );

test("resource pages visit every source once with one API request each", async () => {
  const { mcp, requests } = await connect({
    "/api/v1/views": () => page([teamView(9), teamView(8)], "next"),
    "/api/v1/views?cursor=next": () => page([teamView(7)]),
    "/api/v1/workspace-views": () => page([]),
    "/api/v1/outcomes": () => page([outcome(9)], "more"),
    "/api/v1/outcomes?cursor=more": () => page([outcome(6)]),
    "/api/v1/teams": () => page([team("ENG")], "last"),
    "/api/v1/teams?cursor=last": () => page([team("OPS")]),
  });
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const listed = await mcp.listResources(cursor ? { cursor } : {});
    pages.push(listed.resources.map(({ uri }) => uri));
    cursor = listed.nextCursor;
    expect(requests()).toHaveLength(pages.length);
  } while (cursor !== undefined);
  expect(pages).toEqual([
    [`resolay://views/${idOf(9)}`, `resolay://views/${idOf(8)}`],
    [`resolay://views/${idOf(7)}`],
    [],
    [`resolay://outcomes/${idOf(9)}`],
    [`resolay://outcomes/${idOf(6)}`],
    ["resolay://teams/ENG"],
    ["resolay://teams/OPS"],
  ]);
  expect(requests()).toEqual([
    "/api/v1/views",
    "/api/v1/views?cursor=next",
    "/api/v1/workspace-views",
    "/api/v1/outcomes",
    "/api/v1/outcomes?cursor=more",
    "/api/v1/teams",
    "/api/v1/teams?cursor=last",
  ]);
});

test("unreadable resources are counted, skipped and never end the listing", async () => {
  const { mcp } = await connect({
    "/api/v1/views": () => page([teamView(9, "later"), teamView(8)], "next"),
    "/api/v1/views?cursor=next": () => page([teamView(7, "later")]),
    [`/api/v1/views/${idOf(9)}`]: () => Response.json(teamView(9, "later")),
    "/api/v1/teams": () => page([team("NEW", "later"), team("ENG")]),
  });
  expect(await mcp.listResources({ cursor: "teams." })).toEqual({
    resources: [
      {
        uri: "resolay://teams/ENG",
        name: "Team ENG",
        description: "Team",
        mimeType: "application/json",
      },
    ],
    _meta: { "resolay/unreadableCount": 1 },
  });
  const first = await mcp.listResources();
  expect(first).toMatchObject({
    resources: [
      {
        uri: `resolay://views/${idOf(8)}`,
        name: "Item 8",
        description: "Team view",
        mimeType: "application/json",
      },
    ],
    _meta: { "resolay/unreadableCount": 1 },
  });
  expect(first.resources).toHaveLength(1);
  const second = await mcp.listResources({ cursor: first.nextCursor });
  expect(second).toEqual({
    resources: [],
    nextCursor: expect.any(String),
    _meta: { "resolay/unreadableCount": 1 },
  });
  expect(
    await refusalOf(mcp.readResource({ uri: `resolay://views/${idOf(9)}` })),
  ).toMatchObject({ code: -32603 });
});

test("an invalid resource cursor gives one error, whether the server or the API refuses it", async () => {
  const { mcp, requests } = await connect({
    "/api/v1/views?cursor=nope": () => problem(400, "validation"),
    "/api/v1/teams?cursor=nope": () => problem(400, "validation"),
  });
  const refused = await refusalOf(mcp.listResources({ cursor: "views.nope" }));
  expect(refused.code).toBe(-32602);
  expect(refused.data).toBeUndefined();
  expect(requests()).toHaveLength(1);
  expect(await refusalOf(mcp.listResources({ cursor: "teams.nope" }))).toEqual(
    refused,
  );
  expect(requests()).toHaveLength(2);
  for (const cursor of ["", "nope", "views", "projects.nope", " views.nope"])
    expect(await refusalOf(mcp.listResources({ cursor })), cursor).toEqual(
      refused,
    );
  expect(
    await refusalOf(mcp.listResourceTemplates({ cursor: "views." })),
  ).toEqual(refused);
  expect(requests()).toHaveLength(2);
});

test("a resource URI is checked before any request and reads like a missing one", async () => {
  const id = idOf(1);
  const { mcp, requests } = await connect({
    [`/api/v1/views/${id}`]: () => problem(404, "not-found"),
  });
  const missing = await refusalOf(
    mcp.readResource({ uri: `resolay://views/${id}` }),
  );
  expect(missing.code).toBe(-32002);
  expect(missing.message).toContain("Resource not found");
  expect(missing.data).toBeUndefined();
  for (const uri of [
    "resolay://views/..",
    "resolay://views/%2e%2e",
    `resolay://views/../outcomes/${id}`,
    `resolay://views/${id}/`,
    `resolay://views/${id}#top`,
    `resolay://projects/${id}`,
    `resolay://teams/${id}`,
    "resolay://teams/eng",
    "resolay://teams/E",
    "resolay://teams/ENG/",
    "resolay://teams/%45NG",
    `https://views/${id}`,
    ` resolay://views/${id}`,
    "resolay://views/ENG",
    "",
  ])
    expect(await refusalOf(mcp.readResource({ uri })), uri).toEqual(missing);
  for (const query of ["limit=1", "include=graph"]) {
    const uri = `resolay://views/${id}?${query}`;
    expect(await refusalOf(mcp.readResource({ uri }))).toMatchObject({
      code: -32602,
      message: expect.stringContaining("This resource takes no query."),
    });
  }
  expect(requests()).toHaveLength(1);
});

test("a query reaches the API as the reading tool sends it", async () => {
  const { mcp, requests } = await connect({
    "/api/v1/tasks?limit=200&sort=-updatedAt&archived=false": () => page([]),
    "/api/v1/tasks?limit=2&statusType=started&statusType=completed&sort=-updatedAt&archived=false&rowContext=false":
      () => page([]),
  });
  for (const uri of [
    "resolay://tasks",
    "resolay://tasks?limit=2&statusType=started,completed&rowContext=false",
  ])
    await mcp.readResource({ uri });
  const wrong = [
    "limit=true",
    "limit=1&limit=2",
    "rowContext=yes",
    "priority=",
  ];
  for (const query of wrong)
    expect(
      await refusalOf(mcp.readResource({ uri: `resolay://tasks?${query}` })),
    ).toMatchObject({ code: -32602 });
  expect(requests()).toHaveLength(2);
});

test("any other API refusal keeps its problem", async () => {
  const { mcp } = await connect({
    "/api/v1/views": () => problem(403, "forbidden"),
    [`/api/v1/outcomes/${idOf(1)}`]: () => problem(403, "forbidden"),
    "/api/v1/teams/ENG": () => problem(403, "forbidden"),
  });
  const expected = { code: -32603, data: { status: 403, title: "forbidden" } };
  expect(await refusalOf(mcp.listResources())).toMatchObject(expected);
  for (const uri of [`resolay://outcomes/${idOf(1)}`, "resolay://teams/ENG"])
    expect(await refusalOf(mcp.readResource({ uri }))).toMatchObject(expected);
});

test.each(["request", "connection"])(
  "cancelling the %s aborts the API request of a list and a read",
  async (cancelled) => {
    for (const ask of [
      (mcp: Client, signal: AbortSignal) =>
        mcp.listResources(undefined, { signal }),
      (mcp: Client, signal: AbortSignal) =>
        mcp.readResource({ uri: `resolay://views/${idOf(1)}` }, { signal }),
    ]) {
      const controller = new AbortController();
      const idle = new AbortController().signal;
      const sent = Promise.withResolvers<AbortSignal>();
      const api: typeof fetch = (_, init) => {
        const signal = init?.signal as AbortSignal;
        sent.resolve(signal);
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      };
      const ofRequest = cancelled === "request";
      const mcp = await connectTo(api, ofRequest ? idle : controller.signal);
      const refused = refusalOf(ask(mcp, ofRequest ? controller.signal : idle));
      const signal = await sent.promise;
      expect(signal.aborted).toBe(false);
      controller.abort();
      await refused;
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
    }
  },
);
