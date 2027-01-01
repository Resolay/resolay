import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpError } from "@modelcontextprotocol/sdk/types.js";
import { scopesHeldBy } from "@resolay/schema";
import { expect, onTestFinished, test } from "vitest";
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
import { act, person } from "./task-fixtures.ts";

const transports = ["stdio", "/mcp", "/mcp/readonly"] as const;
type Transport = (typeof transports)[number];
type Token = Credentials & { kind: "token" };

const kinds = ["views", "workspace-views", "outcomes"] as const;
const unknownUris = kinds.map(
  (kind) => `resolay://${kind}/00000000-0000-7000-8000-000000000000`,
);
const cli = fileURLToPath(
  new URL("../../../packages/cli/src/main.ts", import.meta.url),
);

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
    all: await add("workspace-views", lou, { shared: true, filter: [teams] }),
    project: await add("outcomes", lou, joint),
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
  ];

  const url = await listen(app);
  async function connect({ secret }: Token) {
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await mcp.connect(
      transport === "stdio"
        ? new StdioClientTransport({
            command: process.execPath,
            args: ["--conditions=@resolay/source", cli, "mcp"],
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
    const forMia = [own.view, shared.view, own.all, shared.all, shared.project];
    const forOthers = [shared.view, shared.all, shared.project];
    const adminScopes = [...scopesHeldBy("admin")];
    const path = w.openView.replace("resolay://", "/api/v1/");
    const fullAuthority = await send(app, "GET", path, { as: mia.credentials });
    expect(fullAuthority.status).toBe(200);

    for (const [as, visible, others] of [
      [await personalToken(workspace, mia.credentials, ["read"]), forMia, []],
      [await agentToken(workspace, coder), forOthers, Object.values(own)],
      [
        await personalToken(workspace, admin, adminScopes),
        forOthers,
        Object.values(own),
      ],
    ] satisfies [Token, string[], string[]][]) {
      const mcp = await w.connect(as);
      expect(mcp.getServerCapabilities()).toEqual({
        resources: {},
        tools: { listChanged: true },
      });
      const mimeType = "application/json";
      expect(await mcp.listResourceTemplates()).toEqual({
        resourceTemplates: [
          ["Team view", "resolay://views/{id}"],
          ["Workspace view", "resolay://workspace-views/{id}"],
          ["Project", "resolay://outcomes/{id}"],
        ].map(([name, uriTemplate]) => ({ name, uriTemplate, mimeType })),
      });

      const listed = (await walk(mcp)).flat();
      expect(listed).toEqual(visible);
      const fromRest: string[] = [];
      for (const kind of kinds) {
        const { body } = await w.rest(as, `resolay://${kind}`);
        for (const { id } of (body as { data: { id: string }[] }).data)
          fromRest.push(`resolay://${kind}/${id}`);
      }
      expect(listed).toEqual(fromRest);
      for (const uri of listed) {
        const { status, text } = await w.rest(as, uri);
        expect(status).toBe(200);
        expect((await mcp.readResource({ uri })).contents).toEqual([
          { uri, mimeType, text },
        ]);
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
    const gone = [shared.view, own.view, shared.project];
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
    expect(await refusalOf(mcp.listResources())).toMatchObject(refused);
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
    expect(pages.map(({ length }) => length)).toEqual([50, 3, 2, 1]);
    const team = [...many, own.view, shared.view];
    const rest = [own.all, shared.all, shared.project];
    expect(pages.flat()).toEqual([...team, ...rest]);
    expect((await walk(mcp)).flat()).toEqual([added, ...team, ...rest]);
  },
);
