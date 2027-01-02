import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  ActorSummary,
  Comment,
  CreateComment,
  CreateTask,
  contractRoutes,
  Me,
  type ProblemSlug,
  page,
  problemType,
  type SavedView,
  Status,
  type Task,
  type TaskWriteResult,
  UpdateTask,
  Workspace,
} from "@resolay/schema";
import { describe, expect, inject, onTestFinished, test } from "vitest";
import { commandNames } from "../../../packages/cli/src/commands.ts";
import {
  taskListOptions,
  taskUsage,
} from "../../../packages/cli/src/task-commands.ts";
import {
  optionsOf,
  writeUsage,
} from "../../../packages/cli/src/write-commands.ts";
import { operationsNoStepRequests } from "../../../packages/mcp/test/operations-no-step-requests.ts";
import { database } from "../src/db/client.ts";
import { lockUserAccount } from "../src/db/locks.ts";
import { fanOut } from "../src/events/dispatcher.ts";
import { type Credentials, listen, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgentCreatedBy,
  agentScopes,
  agentToken,
  changeVisibility,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  act,
  commentOn,
  newTask,
  patchTask,
  person,
  postTask,
  statusIdOf,
} from "./task-fixtures.ts";

const cliPackage = new URL("../../../packages/cli/", import.meta.url);
const resolay = inject("resolayCli");

function run(args: string[], env: Record<string, string> = {}, input = "") {
  return spawnSync(process.execPath, [resolay, ...args], {
    encoding: "utf8",
    env,
    input,
  });
}

function jsonOf(result: CallToolResult): unknown {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const [content] = result.content;
  if (content?.type !== "text") throw new Error("No text content");
  return JSON.parse(content.text);
}

describe("the resolay CLI", { timeout: 20_000 }, () => {
  test("resolay mcp serves the tools over stdio with RESOLAY_URL and an agent's RESOLAY_CLIENT_ID and RESOLAY_CLIENT_SECRET", async () => {
    const workspace = await setUpWorkspace();
    const mia = await person(workspace, "mia");
    const coder = await addAgentCreatedBy(workspace, mia, "coder");
    const project = await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", coder.id);
    await postTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Parse the fixtures",
    });
    const asCoder = await agentToken(workspace, coder);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolay, "mcp"],
      env: {
        RESOLAY_URL: `${await listen(workspace.app)}/`,
        RESOLAY_CLIENT_ID: coder.clientId,
        RESOLAY_CLIENT_SECRET: coder.clientSecret,
      },
      stderr: "pipe",
    });
    const errors: Error[] = [];
    const mcp = new Client({ name: "test", version: "0.0.0" });
    mcp.onerror = (error) => errors.push(error);
    await mcp.connect(transport);
    onTestFinished(() => mcp.close());

    const { tools } = await mcp.listTools();
    expect(tools).toHaveLength(50);
    expect(tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "list_events",
        "reorder_task",
        "list_projects",
        "get_project",
        "list_teams",
        "get_team",
      ]),
    );
    expect(tools.map(({ name }) => name)).not.toContain("get_notifications");
    expect(tools.map(({ name }) => name)).not.toContain("mark_notification");

    const me = Me.parse(
      jsonOf(
        (await mcp.callTool({
          name: "whoami",
          arguments: {},
        })) as CallToolResult,
      ),
    );
    expect(me).toMatchObject({ id: coder.id, kind: "agent" });
    expect(
      Workspace.parse(
        jsonOf(
          (await mcp.callTool({
            name: "get_workspace",
            arguments: {},
          })) as CallToolResult,
        ),
      ),
    ).toEqual(
      Workspace.parse(
        (await send(workspace.app, "GET", "/api/v1/workspace", { as: asCoder }))
          .body,
      ),
    );
    const [firstStatus] = (
      (
        await send(workspace.app, "GET", "/api/v1/projects/ENG/statuses", {
          as: asCoder,
        })
      ).body as { data: unknown[] }
    ).data;
    const backlog = Status.parse(firstStatus);
    expect(
      jsonOf(
        (await mcp.callTool({
          name: "get_task_status",
          arguments: { project: "ENG", name: backlog.name },
        })) as CallToolResult,
      ),
    ).toEqual({ ...backlog, teamId: backlog.projectId });

    const posted = Comment.parse(
      jsonOf(
        (await mcp.callTool({
          name: "save_comment",
          arguments: {
            taskId: "ENG-1",
            body: "Parsing the fixtures.",
            type: "agent_progress",
          },
        })) as CallToolResult,
      ),
    );
    const listed = await send(
      workspace.app,
      "GET",
      "/api/v1/tasks/ENG-1/comments",
      { as: workspace.admin },
    );
    expect(page(Comment).parse(listed.body).data).toEqual([posted]);
    expect(posted).toMatchObject({
      type: "agent_progress",
      authorId: coder.id,
    });
    expect(
      ActorSummary.parse(
        jsonOf(
          (await mcp.callTool({
            name: "get_user",
            arguments: { query: mia.id },
          })) as CallToolResult,
        ),
      ).handle,
    ).toBe("mia");
    expect(errors).toEqual([]);
  });

  test.each([["--help"], ["-h"], ["mcp", "--help"], ["mcp", "-h"]])(
    "resolay %s prints the usage on stdout and exits 0 without env",
    (...args) => {
      const ran = run(args);
      expect(ran.status).toBe(0);
      for (const word of [
        "resolay mcp",
        "--help",
        "--version",
        "RESOLAY_URL",
        "RESOLAY_TOKEN",
        "RESOLAY_CLIENT_ID",
        "RESOLAY_CLIENT_SECRET",
      ]) {
        expect(ran.stdout).toContain(word);
      }
      expect(ran.stderr).toBe("");
    },
  );

  test("resolay --version prints the package version", () => {
    const { version } = JSON.parse(
      readFileSync(new URL("package.json", cliPackage), "utf8"),
    ) as { version: string };
    const ran = run(["--version"]);
    expect(ran.status).toBe(0);
    expect(ran.stdout).toBe(`${version}\n`);
  });

  const url = "http://127.0.0.1:1";
  test.each([
    ["no variables", {}, "RESOLAY_URL"],
    [
      "a client ID without its secret",
      { RESOLAY_URL: url, RESOLAY_CLIENT_ID: "id" },
      "RESOLAY_CLIENT_SECRET",
    ],
    [
      "a token and a client pair",
      {
        RESOLAY_URL: url,
        RESOLAY_TOKEN: "rsp_secret",
        RESOLAY_CLIENT_ID: "id",
        RESOLAY_CLIENT_SECRET: "secret",
      },
      "not both",
    ],
  ])(
    "resolay mcp with %s exits 2 with one line on stderr that names what to set",
    (_, env, named) => {
      const ran = run(["mcp"], env);
      expect(ran.status).toBe(2);
      expect(ran.stdout).toBe("");
      expect(ran.stderr.trimEnd().split("\n")).toHaveLength(1);
      expect(ran.stderr).toContain(named);
    },
  );

  test.each([
    [["serve"], "serve"],
    [["--unknown"], "--unknown"],
    [["mcp", "--unknown"], "--unknown"],
    [["mcp", "extra"], "extra"],
    [["--help", "extra"], "extra"],
    [["mcp", ""], '""'],
  ])(
    "an unknown command or option %j names %s on stderr with the usage and exits 2",
    (args, named) => {
      const ran = run(args);
      expect(ran.status).toBe(2);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toContain(named);
      expect(ran.stderr).toContain("resolay mcp");
    },
  );
});

async function runAsync(
  args: string[],
  env: Record<string, string>,
  input = "",
) {
  const child = spawn(process.execPath, [resolay, ...args], {
    env,
    timeout: 15_000,
  });
  child.stdin.end(input);
  const [stdout, stderr, [status]] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);
  return { status, stdout, stderr };
}

async function readers() {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await person(workspace, "mia");
  const zoe = await person(workspace, "zoe");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  const team = await createProject(workspace, admin, "ENG");
  const hidden = await createProject(workspace, zoe.credentials, "HID");
  const open = await createProject(workspace, zoe.credentials, "OPEN");
  await changeVisibility(workspace, zoe.credentials, "OPEN", "public");
  for (const { id } of [mia, coder]) await setMember(workspace, "ENG", id);
  const asMia = await personalToken(workspace, mia.credentials, ["read"]);
  const asWriter = await personalToken(workspace, mia.credentials, agentScopes);
  const asAdmin = await personalToken(workspace, admin, [
    "read",
    "tasks:write",
    "admin",
  ]);
  const asCoder = await agentToken(workspace, coder);
  const url = await listen(app);
  const create = async (as: Credentials, path: string, body: object) => {
    const sent = await send(app, "POST", `/api/v1/${path}`, { as, body });
    expect(sent.status, sent.text).toBe(201);
    return sent.body as { id: string };
  };
  const api = async (as: Credentials, path: string, status = 200) => {
    const headers = { "Resolay-Client": "mcp" };
    const sent = await send(app, "GET", `/api/v1/${path}`, { as, headers });
    expect(sent.status, sent.text).toBe(status);
    return sent.body as { data: { id: string }[]; nextCursor: string | null };
  };
  const withToken = ({ secret }: { secret: string }) => ({
    RESOLAY_URL: url,
    RESOLAY_TOKEN: secret,
  });
  return {
    workspace,
    miaId: mia.id,
    coderId: coder.id,
    app,
    team,
    hidden,
    open,
    admin,
    mia: { as: asMia, env: withToken(asMia) },
    writer: { as: asWriter, env: withToken(asWriter) },
    privileged: { as: asAdmin, env: withToken(asAdmin) },
    coder: {
      as: asCoder,
      env: {
        RESOLAY_URL: url,
        RESOLAY_CLIENT_ID: coder.clientId,
        RESOLAY_CLIENT_SECRET: coder.clientSecret,
      },
    },
    zoe: zoe.credentials,
    create,
    api,
  };
}

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof readers>>["api"]>>;

async function read<Out = Page>(args: string[], env: Record<string, string>) {
  const ran = await runAsync(args, env);
  expect(ran, args.join(" ")).toMatchObject({ status: 0, stderr: "" });
  expect(ran.stdout.trimEnd().split("\n")).toHaveLength(1);
  return JSON.parse(ran.stdout) as Out;
}

describe("reading views and projects", { timeout: 60_000 }, () => {
  test("view list and view get print what the API answers a person and an agent", async () => {
    const { team, mia, coder, admin, create, api } = await readers();
    const shared = { name: "Shared", shared: true };
    const own = await create(admin, "views", { ...shared, teamId: team.id });
    const wide = await create(admin, "workspace-views", shared);
    for (const { as, env } of [mia, coder])
      for (const [args, path] of [
        [["list"], "views"],
        [["list", "--team", "ENG"], "views?team=ENG"],
        [["list", "--workspace"], "workspace-views"],
        [["get", own.id], `views/${own.id}`],
        [["get", wide.id, "--workspace"], `workspace-views/${wide.id}`],
      ] as const)
        expect(await read(["view", ...args], env)).toEqual(await api(as, path));
  });

  test("view list prints one page, and its cursor leads through every view once", async () => {
    const { team, mia, admin, create, api } = await readers();
    for (const [path, flags] of [
      ["views", []],
      ["workspace-views", ["--workspace"]],
    ] as const) {
      for (const name of ["A", "B", "C"])
        await create(admin, path, {
          name,
          shared: true,
          ...(path === "views" && { teamId: team.id }),
        });
      const ids: string[] = [];
      let cursor: string | null = null;
      for (const left of [2, 1, 0]) {
        const next: string[] = cursor === null ? [] : ["--cursor", cursor];
        const args = ["view", "list", ...flags, "--limit", "1", ...next];
        const page = await read(args, mia.env);
        expect(page.data).toHaveLength(1);
        expect(page.nextCursor === null).toBe(left === 0);
        ids.push(...page.data.map(({ id }) => id));
        cursor = page.nextCursor;
      }
      const all = await api(mia.as, path);
      expect(ids).toEqual(all.data.map(({ id }) => id));
    }
  });

  test("project list and project get print the projects that several teams share", async () => {
    const { app, team, mia, admin, create, api } = await readers();
    for (const state of ["planned", "started", "paused"])
      await create(admin, "outcomes", {
        name: state,
        state,
        leadTeamId: team.id,
      });
    const old = await create(admin, "outcomes", {
      name: "Old",
      leadTeamId: team.id,
    });
    await send(app, "POST", `/api/v1/outcomes/${old.id}/archive`, {
      as: admin,
    });
    for (const [args, path, count] of [
      [["list", "--time-zone", "Asia/Tokyo"], "?timeZone=Asia/Tokyo", 3],
      [
        ["list", "--state", "planned", "--state", "started", "--team", "ENG"],
        "?state=planned&state=started&team=ENG",
        2,
      ],
      [["list", "--archived"], "?archived=true", 1],
    ] as const) {
      const page = await read(["project", ...args], mia.env);
      expect(page.data).toHaveLength(count);
      expect(page).toEqual(await api(mia.as, `outcomes${path}`));
    }
    expect(
      await read(["project", "get", old.id, "--time-zone", "UTC"], mia.env),
    ).toEqual(await api(mia.as, `outcomes/${old.id}?timeZone=UTC`));
  });

  test("an admin key reads only joined teams, and a hidden ID fails like an unknown one", async () => {
    const { hidden, open, privileged, zoe, create, api } = await readers();
    const shared = { name: "Shared", shared: true };
    const unknown = "00000000-0000-4000-8000-000000000000";
    const project = { name: "Hidden", leadTeamId: hidden.id };
    const { id: projectId } = await create(zoe, "outcomes", project);
    const views = [
      await create(zoe, "views", { ...shared, teamId: hidden.id }),
      await create(zoe, "views", { ...shared, teamId: open.id }),
    ];
    for (const [args, path] of [
      ...views.map(({ id }) => [["view", "get", id], `views/${id}`] as const),
      [["view", "get", unknown], `views/${unknown}`],
      [["view", "list", "--team", "HID"], "views?team=HID"],
      [["project", "get", projectId], `outcomes/${projectId}`],
    ] as const) {
      const ran = await runAsync([...args], privileged.env);
      expect(ran).toMatchObject({ status: 1, stdout: "" });
      expect(JSON.parse(ran.stderr)).toEqual(
        await api(privileged.as, path, 404),
      );
    }
    for (const kind of ["view", "project"])
      expect((await read([kind, "list"], privileged.env)).data).toEqual([]);
  });

  test("control characters are escaped, and a failure prints no secret", async () => {
    const { admin, mia, create, api } = await readers();
    const body = { name: "A\u009b31m\u202eB", shared: true };
    const { id } = await create(admin, "workspace-views", body);
    const args = ["view", "get", id, "--workspace"];
    const ran = await runAsync(args, mia.env);
    expect(ran.stdout).toContain("A\\u009b31m\\u202eB");
    expect(JSON.parse(ran.stdout)).toEqual(
      await api(mia.as, `workspace-views/${id}`),
    );
    const secret = { RESOLAY_TOKEN: "rsp_hush", RESOLAY_HEADERS: "x-key=hush" };
    for (const env of [{}, { RESOLAY_URL: "http://127.0.0.1:1" }]) {
      const failed = await runAsync(args, { ...mia.env, ...secret, ...env });
      expect(failed).toMatchObject({ status: 1, stdout: "" });
      expect(JSON.parse(failed.stderr)).toHaveProperty("title");
      expect(failed.stderr).not.toMatch(/hush|x-key|127\.0\.0\.1/);
    }
  });

  test.each([
    [["view", "get", ".."], "at id"],
    [["view", "get"], "one ID"],
    [["project", "get", "ENG"], "at id"],
    [["view", "list", "--workspace", "--team", "ENG"], '"team"'],
    [["view", "list", "--limit", "201"], "at limit"],
    [["project", "list", "--state", "open"], "at state"],
    [["project", "list", "--all"], "--all"],
    [["view", "delete"], "view delete"],
    [["team", "get"], "one team key"],
    [["team", "get", "ENG", "OPS"], "one team key"],
    [["team", "get", "eng"], "at key"],
    [["team", "list", "--team", "ENG"], "'--team'"],
    [["team", "list", "--limit", "201"], "at limit"],
    [["team", "create"], "team create"],
  ])("%j is refused before any request and names %s", (args, named) => {
    const ran = run(args);
    expect(ran).toMatchObject({ status: 2, stdout: "" });
    expect(ran.stderr).toContain(named);
  });

  test.each(["view", "team"])("%s --help prints the usage", (resource) => {
    const ran = run([resource, "list", "--help"]);
    expect(ran).toMatchObject({ status: 0, stderr: "" });
    expect(ran.stdout).toContain("resolay project get");
    expect(ran.stdout).toContain("resolay team get");
  });
});

type Reply = { status: number; type: string; body: string };

async function relay(url: string, change: (reply: Reply) => Reply | null) {
  const keys: unknown[] = [];
  const server = createServer(async (request, response) => {
    keys.push(request.headers["idempotency-key"]);
    const headers = new Headers();
    for (const name of [
      "authorization",
      "content-type",
      "idempotency-key",
      "if-match",
      "resolay-client",
    ]) {
      const value = request.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    const sent = await text(request);
    const answer = await fetch(`${url}${request.url}`, {
      method: request.method ?? "GET",
      headers,
      ...(sent && { body: sent }),
    });
    const reply = change({
      status: answer.status,
      type: answer.headers.get("content-type") ?? "",
      body: await answer.text(),
    });
    if (!reply) {
      response.destroy();
      return;
    }
    response.writeHead(reply.status, { "content-type": reply.type });
    response.end(reply.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, keys };
}

async function dropFirstAnswer(url: string, status?: number) {
  let dropped = false;
  const relayed = await relay(url, (reply) => {
    if (dropped || (status && reply.status !== status)) return reply;
    dropped = true;
    return null;
  });
  return relayed.url;
}

type Ran = Awaited<ReturnType<typeof runAsync>>;

function saved(ran: Ran) {
  expect(ran).toMatchObject({ status: 0, stderr: "" });
  return JSON.parse(ran.stdout) as SavedView;
}

function expectRefusal(ran: Ran, slug: ProblemSlug, more: object = {}) {
  expect(ran).toMatchObject({ status: 1, stdout: "" });
  const problem = JSON.parse(ran.stderr);
  expect(problem).toMatchObject({ type: problemType(slug), ...more });
  expect(problem).not.toHaveProperty("result");
}

describe("reading teams", { timeout: 60_000 }, () => {
  function expectProblem(ran: Ran, problem: unknown) {
    expect(ran).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(ran.stderr)).toEqual(problem);
  }

  test("team list and team get print only joined teams to a person, an agent and an admin key", async () => {
    const { app, mia, coder, privileged, api } = await readers();
    for (const [{ as, env }, keys] of [
      [mia, ["ENG"]],
      [coder, ["ENG"]],
      [privileged, ["ACM", "ENG"]],
    ] as const) {
      const listed = await read(["team", "list"], env);
      expect(listed.data).toMatchObject(keys.map((key) => ({ key })));
      const got = await read(["team", "get", "ENG"], env);
      for (const path of ["teams", "projects"]) {
        expect(listed).toEqual(await api(as, path));
        expect(got).toEqual(await api(as, `${path}/ENG`));
      }
      for (const key of ["HID", "OPEN", "GONE"]) {
        const problem = await api(as, `teams/${key}`, 404);
        expectProblem(await runAsync(["team", "get", key], env), problem);
        expect(await api(as, `projects/${key}`, 404)).toEqual(problem);
      }
    }
    const as = privileged.as;
    const visit = await send(app, "GET", "/api/v1/teams/OPEN", { as });
    expect(visit.status).toBe(200);
  });

  test("team list pages name every team once when one is created in between", async () => {
    const { workspace, admin, privileged, api } = await readers();
    const { as, env } = privileged;
    const list = ["team", "list", "--limit", "1"];
    const first = await read(list, env);
    await createProject(workspace, admin, "NEW");
    const second = await read(
      [...list, "--cursor", `${first.nextCursor}`],
      env,
    );
    const last = await read([...list, "--cursor", `${second.nextCursor}`], env);
    expect([first, second, last]).toMatchObject([
      { data: [{ key: "ACM" }] },
      { data: [{ key: "ENG" }] },
      { data: [{ key: "NEW" }], nextCursor: null },
    ]);
    expectProblem(
      await runAsync(["team", "list", "--cursor", "nope"], env),
      await api(as, "teams?cursor=nope", 400),
    );
  });

  test("team get with a former key prints the team with its current key", async () => {
    const { app, admin, mia, api } = await readers();
    const before = await read(["team", "get", "ENG"], mia.env);
    const key = "CORE";
    const renamed = await send(app, "PATCH", "/api/v1/teams/ENG", {
      as: admin,
      body: { key },
    });
    expect(renamed.status, renamed.text).toBe(200);
    const after = await read(["team", "get", "ENG"], mia.env);
    expect(after).toEqual({ ...before, key });
    expect(after).toEqual(await api(mia.as, "teams/CORE"));
    expect((await read(["team", "list"], mia.env)).data).toEqual([after]);
  });

  test("a key without read gets the API's refusal from team list and team get", async () => {
    const { workspace, zoe, mia, api } = await readers();
    const as = await personalToken(workspace, zoe, ["comments:write"]);
    const env = { ...mia.env, RESOLAY_TOKEN: as.secret };
    for (const [args, path] of [
      [["list"], "teams"],
      [["get", "HID"], "teams/HID"],
    ] as const)
      expectProblem(
        await runAsync(["team", ...args], env),
        await api(as, path, 403),
      );
  });

  test("team list counts a team of a newer server that it skips", async () => {
    const { privileged } = await readers();
    const { url } = await relay(privileged.env.RESOLAY_URL, (reply) => ({
      ...reply,
      body: reply.body.replace('"private"', '"later"'),
    }));
    const env = { ...privileged.env, RESOLAY_URL: url };
    expect(await read(["team", "list"], env)).toMatchObject({
      data: [{ key: "ENG" }],
      nextCursor: null,
      unreadableCount: 1,
    });
  });
});

describe("writing with the other commands", { timeout: 60_000 }, () => {
  async function writers() {
    const at = await readers();
    const { workspace, admin, team, miaId } = at;
    const task = { projectId: team.id, assigneeId: miaId };
    const first = await newTask(workspace, admin, { ...task, title: "First" });
    const second = await newTask(workspace, admin, { ...task, title: "Next" });
    await commentOn(workspace, admin, "ENG-1", "Theirs");
    return { ...at, first, second };
  }

  test("one write of each group saves what REST then answers the same caller", async () => {
    const { workspace, writer, privileged, api, create, ...at } =
      await writers();
    const thread = "tasks/ENG-1/comments";
    const mine = await create(writer.as, thread, { body: "Mine" });
    const edit = ["comment", "edit", mine.id, "--body", "Edited"];
    const edited = await read(edit, writer.env);
    expect((await api(writer.as, thread)).data.at(-1)).toEqual(edited);

    await fanOut(database(workspace.pool));
    const inbox = async () =>
      (await api(writer.as, "notifications")).data[0] as unknown as {
        id: string;
        task: object;
      };
    const { id } = await inbox();
    const marked = await read(
      ["notification", "mark", id, "--read"],
      writer.env,
    );
    const notice = await inbox();
    const task = { ...notice.task, teamId: at.team.id };
    expect(marked).toEqual({ ...notice, task });

    const named = ["--name", "Bug", "--color", "#aa0000", "--team", "ENG"];
    const label = await read(["label", "create", ...named], privileged.env);
    const [saved] = (await api(privileged.as, "labels?project=ENG")).data;
    expect(label).toEqual({ ...saved, teamId: at.team.id });

    const move = ["reorder", at.first.id, "--team", "ENG"];
    await read(["task", ...move, "--after", at.second.id], writer.env);
    const order = await api(writer.as, "tasks?team=ENG&sort=manual");
    expect(order.data.map((row) => row.id)).toEqual([
      at.second.id,
      at.first.id,
    ]);
  });

  test("project create, update and post save what REST answers, and none clears one field", async () => {
    const { writer, miaId, api } = await writers();
    const fields = ["--name", "Launch", "--lead-team", "ENG", "--lead", miaId];
    const dated = ["--target-on", "2027-03-01", "--description", "Ship it"];
    const project = await read<{ id: string }>(
      ["project", "create", ...fields, ...dated],
      writer.env,
    );
    const path = `outcomes/${project.id}`;
    expect(await api(writer.as, path)).toEqual(project);
    const change = ["project", "update", project.id, "--if-match", "1"];
    const cleared = await read([...change, "--target-on", "none"], writer.env);
    expect(cleared).toEqual({
      ...project,
      targetOn: null,
      version: 2,
      updatedAt: expect.any(String),
    });
    expect(await api(writer.as, path)).toEqual(cleared);
    const news = ["--health", "onTrack", "--body", "Fine"];
    const posted = await read(
      ["project", "post", project.id, ...news],
      writer.env,
    );
    expect((await api(writer.as, `${path}/updates`)).data).toEqual([posted]);
  });

  test("a comment of another person is not edited", async () => {
    const { writer, api } = await writers();
    const before = await api(writer.as, "tasks/ENG-1/comments");
    const [theirs] = before.data;
    const edit = ["comment", "edit", `${theirs?.id}`, "--body", "Mine"];
    expectRefusal(await runAsync(edit, writer.env), "forbidden");
    expect(await api(writer.as, "tasks/ENG-1/comments")).toEqual(before);
  });
});

describe("reading tasks", { timeout: 60_000 }, () => {
  async function taskReaders() {
    const at = await readers();
    const { workspace, admin, team, hidden, zoe, miaId } = at;
    const inTeam = { projectId: team.id };
    const project = { name: "Launch", leadTeamId: team.id };
    const { id: projectId } = await at.create(admin, "outcomes", project);
    const statusId = await statusIdOf(workspace, "ENG", "started");
    const doneId = await statusIdOf(workspace, "ENG", "completed");
    const parent = await newTask(workspace, admin, {
      ...inTeam,
      title: "Parent",
      statusId,
      assigneeId: miaId,
      outcomeId: projectId,
    });
    await newTask(workspace, admin, {
      ...inTeam,
      title: "Child",
      parentId: parent.id,
      priority: 1,
    });
    await newTask(workspace, admin, {
      ...inTeam,
      title: "Done",
      statusId: doneId,
    });
    await newTask(workspace, zoe, { projectId: hidden.id, title: "Hidden" });
    for (const body of ["First", "Needle", "Last"])
      await commentOn(workspace, admin, "ENG-1", body);
    return { ...at, parent, projectId };
  }

  test("whoami, task get and comment list print what the API answers a person and an agent", async () => {
    const { mia, coder, parent, api } = await taskReaders();
    for (const { as, env } of [mia, coder])
      for (const [args, path] of [
        [["whoami"], "me"],
        [["task", "get", "ENG-1"], "tasks/ENG-1"],
        [
          ["task", "get", parent.id, "--include", "comments,graph"],
          `tasks/${parent.id}?include=comments,graph`,
        ],
        [["comment", "list", "ENG-1"], "tasks/ENG-1/comments"],
      ] as const)
        expect(await read([...args], env)).toEqual(await api(as, path));
  });

  test("task list prints the tasks that the API answers for each kind of filter", async () => {
    const { mia, projectId, api } = await taskReaders();
    for (const [args, query, titles] of [
      [
        ["--team", "ENG", "--sort", "manual"],
        "team=ENG&sort=manual",
        ["Child", "Done", "Parent"],
      ],
      [["--project", projectId], `outcome=${projectId}`, ["Parent"]],
      [["--project", "none"], "outcome=none", ["Child", "Done"]],
      [
        ["--status-type", "started", "--status-type", "completed"],
        "statusType=started&statusType=completed",
        ["Done", "Parent"],
      ],
      [["--holder", "me", "--open"], "holder=me&open=true", ["Parent"]],
      [["--no-open"], "open=false", ["Done"]],
      [["--parent", "ENG-1"], "parent=ENG-1", ["Child"]],
      [["--priority", "1"], "priority=1", ["Child"]],
      [
        ["--updated-after", "2020-01-01T00:00:00+09:00", "--row-context"],
        "updatedAfter=2020-01-01T00:00:00%2B09:00&rowContext=true",
        ["Child", "Done", "Parent"],
      ],
      [["--q", "needle", "--comments"], "q=needle&comments=true", ["Parent"]],
    ] as const) {
      const listed = await read(["task", "list", ...args], mia.env);
      expect(listed, query).toEqual(await api(mia.as, `tasks?${query}`));
      const found = listed.data.map((task) => Reflect.get(task, "title"));
      expect(found.sort(), query).toEqual(titles);
    }
    await api(mia.as, "tasks?priority=1&priority=2", 400);
  });

  test.each([
    [["task", "list"], "tasks"],
    [["comment", "list", "ENG-1"], "tasks/ENG-1/comments"],
  ])("%j leads through two pages with its cursor", async (list, path) => {
    const { mia, api } = await taskReaders();
    const paged = [...list, "--limit", "2"];
    const first = await read(paged, mia.env);
    const cursor = ["--cursor", `${first.nextCursor}`];
    const last = await read([...paged, ...cursor], mia.env);
    expect([first.data.length, last.data.length]).toEqual([2, 1]);
    expect(last.nextCursor).toBeNull();
    const all = await api(mia.as, path);
    expect([...first.data, ...last.data]).toEqual(all.data);
  });

  test("the usage of task list names every option that the API schema gives", () => {
    const [usage = ""] = taskUsage.split("resolay task get");
    const named = usage.replaceAll("[no-]", "").match(/(?<=--)[a-z-]+/g);
    expect(named?.sort()).toEqual(Object.keys(taskListOptions).sort());
  });

  test("a hidden task fails like an unknown one, and a revoked token like in the API", async () => {
    const { workspace, mia, zoe, create, api } = await taskReaders();
    const token = { name: "Old", scopes: ["read"] };
    const made = await create(zoe, "me/tokens", token);
    const revoked = { kind: "token", secret: `${Reflect.get(made, "secret")}` };
    await act(workspace, zoe, "DELETE", `/api/v1/me/tokens/${made.id}`);
    const old = {
      as: revoked as Credentials,
      env: { ...mia.env, RESOLAY_TOKEN: revoked.secret },
    };
    for (const [args, path, { as, env }, status] of [
      [["task", "get", "HID-1"], "tasks/HID-99", mia, 404],
      [["comment", "list", "HID-1"], "tasks/HID-99/comments", mia, 404],
      [["task", "list", "--team", "HID"], "tasks?team=GONE", mia, 404],
      [["whoami"], "me", old, 401],
      [["task", "list"], "tasks", old, 401],
      [["task", "get", "ENG-1"], "tasks/ENG-1", old, 401],
      [["comment", "list", "ENG-1"], "tasks/ENG-1/comments", old, 401],
    ] as const) {
      const ran = await runAsync([...args], env);
      expect(ran, args.join(" ")).toMatchObject({ status: 1, stdout: "" });
      expect(JSON.parse(ran.stderr)).toEqual(await api(as, path, status));
    }
  });

  test.each([
    [["task", "get"], "one task"],
    [["comment", "list", ".."], "at ref"],
    [["task", "list", "--team", "eng"], "at team"],
    [["whoami", "extra"], "whoami extra"],
    [["task", "list", "--priority", "1", "--priority", "2"], "--priority once"],
    [["task", "list", "--open", "--no-open"], "--open once"],
    [
      ["task", "get", "ENG-1", "--include=relay", "--include=graph"],
      "--include",
    ],
    [["comment", "list", "ENG-1", "--type=a", "--type=b"], "--type once"],
    [["view", "list", "--team", "ENG", "--team", "OPS"], "--team once"],
  ])("%j is refused before any request and names %s", (args, named) => {
    const ran = run(args);
    expect(ran).toMatchObject({ status: 2, stdout: "" });
    expect(ran.stderr).toContain(named);
  });
});

describe("writing tasks and comments", { timeout: 60_000 }, () => {
  const pull = "https://github.com/example/service/pull/17";
  const hard = 'It\'s "$(id)" `id` $HOME\\n\n\n- 2 %s\t鍵\n';

  async function taskWriters() {
    const at = await readers();
    const { workspace, admin, team, miaId, create } = at;
    const project = { name: "Launch", leadTeamId: team.id };
    const { id: outcomeId } = await create(admin, "outcomes", project);
    const label = { name: "Bug", color: "#ff0000", projectId: team.id };
    const { id: labelId } = await create(admin, "labels", label);
    const first = { projectId: team.id, title: "First" };
    await newTask(workspace, admin, first);
    const fields = {
      ...first,
      description: hard,
      priority: 0,
      assigneeId: miaId,
      parentId: "ENG-1",
      labelIds: [labelId],
      dueOn: "2027-02-01",
      outcomeId,
    };
    await newTask(workspace, admin, fields);
    return { ...at, fields };
  }

  const printed = (ran: Ran) => {
    expect(ran).toMatchObject({ status: 0, stderr: "" });
    return JSON.parse(ran.stdout) as TaskWriteResult & Comment;
  };

  test("REST replays each write of a person and an agent as the same request with the same answer", async () => {
    const at = await taskWriters();
    const { app, workspace, admin, writer, coder, fields, coderId } = at;
    const path = `${tmpdir()}/resolay-${coderId}.md`;
    writeFileSync(path, hard);
    onTestFinished(() => rmSync(path));
    for (const { as, env } of [writer, coder]) {
      const same = async (
        args: string,
        [method, url]: [string, string],
        body: object,
        match = {},
      ) => {
        const key = `${method} ${url}`;
        const all = [...args.split(" "), "--idempotency-key", key];
        const answer = printed(await runAsync(all, env, hard));
        const client = { "Resolay-Client": "mcp", "idempotency-key": key };
        const headers = { ...client, ...match };
        const options = { as, body, headers };
        const sent = await send(app, method, `/api/v1/${url}`, options);
        expect(sent.headers.get("idempotency-replayed"), sent.text).toBe(
          "true",
        );
        expect(answer).toEqual(sent.body);
        return answer;
      };
      const { task } = await same(
        `task create --team ENG --title First --description-file - --priority 0 --assignee ${fields.assigneeId} --parent ENG-1 --project ${fields.outcomeId} --label ${fields.labelIds} --due-on 2027-02-01 --blocks ENG-2 --pull-request ${pull}`,
        ["POST", "tasks"],
        { ...fields, blocks: ["ENG-2"], pullRequests: [{ url: pull }] },
      );
      expect(task.description).toBe(hard);
      const ref = task.identifier;
      await same(
        `task update ${ref} --if-match ${task.version} --delegate ${coderId} --handoff-note-file ${path} --label none --remove-blocks ENG-2 --related ENG-2 --remove-pull-request ${pull}`,
        ["PATCH", `tasks/${ref}`],
        {
          delegateId: coderId,
          handoffNote: hard,
          labelIds: [],
          removeBlocks: ["ENG-2"],
          related: ["ENG-2"],
          removePullRequests: [pull],
        },
        { "if-match": `"${task.version}"` },
      );
      const { id: parentId } = await commentOn(workspace, admin, ref, "Root");
      const reply = await same(
        `comment create ${ref} --parent ${parentId} --body-file -`,
        ["POST", `tasks/${ref}/comments`],
        { body: hard, parentId },
      );
      expect(reply).toMatchObject({ body: hard.trim(), parentId });
      expect(await read(["status", "list", "--team", "ENG"], env)).toEqual(
        await at.api(as, "teams/ENG/statuses"),
      );
    }
  });

  test("an update changes the named field and leaves every other one", async () => {
    const { writer, api } = await taskWriters();
    const stored = async () =>
      (await api(
        writer.as,
        "tasks/ENG-2?include=pullRequests",
      )) as unknown as Task;
    const pullRequests = [{ url: pull, title: "Fix the export" }];
    for (const [given, changed] of [
      ["--due-on=none", { dueOn: null }],
      ["--project=none", { outcomeId: null }],
      ["--parent=none", { parentId: null }],
      ["--assignee=none", { assigneeId: null, holderId: null }],
      ["--label=none", { labelIds: [] }],
      ["--clear-description", { description: "" }],
      [`--title=${hard}`, { title: hard.trim() }],
      [
        `--pull-request=${pull} Fix the export`,
        { pullRequests, pullRequestCount: 1 },
      ],
    ] as const) {
      const { version, updatedAt, holderSince, ...before } = await stored();
      expect(before).not.toMatchObject(changed);
      printed(await runAsync(["task", "update", "ENG-2", given], writer.env));
      expect(await stored()).toMatchObject({ ...before, ...changed });
    }
  });

  test("an old version, a hidden task and a read-only key are refused without a repeat and change nothing", async () => {
    const at = await taskWriters();
    const { workspace, writer, mia, zoe, hidden, api } = at;
    await newTask(workspace, zoe, { projectId: hidden.id, title: "Hidden" });
    await patchTask(workspace, at.admin, "ENG-2", { priority: 1 });
    const { url, keys } = await relay(writer.env.RESOLAY_URL, (reply) => reply);
    const state = async () => [
      await api(zoe, "tasks"),
      await api(writer.as, "tasks"),
      await api(writer.as, "tasks/ENG-2/comments"),
    ];
    const before = await state();
    const unseen: string[] = [];
    for (const [args, { env }, slug, sent = ["k"]] of [
      [
        "task update ENG-2 --title=A --if-match=1",
        writer,
        "precondition-failed",
      ],
      ["task update HID-1 --title=A", writer, "not-found"],
      ["task update HID-99 --title=A", writer, "not-found"],
      ["comment create HID-1 --body=A", writer, "not-found"],
      ["comment create HID-99 --body=A", writer, "not-found"],
      ["task create --team=HID --title=A", writer, "not-found", [undefined]],
      ["task create --team=GONE --title=A", writer, "not-found", [undefined]],
      ["task update ENG-2 --team=HID", writer, "not-found", [undefined]],
      ["task update ENG-2 --title=A", mia, "forbidden"],
      ["comment create ENG-2 --body=A", mia, "forbidden"],
      ["task create --team=ENG --title=A", mia, "forbidden", [undefined, "k"]],
    ] as const) {
      const all = [...args.split(" "), "--idempotency-key=k"];
      const ran = await runAsync(all, { ...env, RESOLAY_URL: url });
      expectRefusal(ran, slug);
      expect(keys.splice(0)).toEqual(sent);
      if (slug === "not-found") unseen.push(ran.stderr);
    }
    expect(new Set(unseen).size).toBe(1);
    expect(await state()).toEqual(before);
  });

  test("a write whose answer is lost is unknown, and its repeat with the key saves once", async () => {
    const { writer, api } = await taskWriters();
    for (const [args, path, more] of [
      ["task create --team=ENG --title=New", "tasks", 1],
      ["task update ENG-2 --title=Now --if-match=1", "tasks", 0],
      ["comment create ENG-1 --body=Hi", "tasks/ENG-1/comments", 1],
    ] as const) {
      const before = await api(writer.as, path);
      const status = more ? 201 : 200;
      const url = await dropFirstAnswer(writer.env.RESOLAY_URL, status);
      const env = { ...writer.env, RESOLAY_URL: url };
      const all = [...args.split(" "), "--idempotency-key", args];
      const lost = await runAsync(all, env);
      expect(lost).toMatchObject({ status: 1, stdout: "" });
      expect(JSON.parse(lost.stderr)).toHaveProperty("result", "unknown");
      const saved = await api(writer.as, path);
      expect(saved).not.toEqual(before);
      expect(saved.data).toHaveLength(before.data.length + more);
      printed(await runAsync(all, env));
      expect(await api(writer.as, path)).toEqual(saved);
    }
  });

  test("a lost answer about the team stops the write, and is not reported as unknown", async () => {
    const { writer, api } = await taskWriters();
    const before = await api(writer.as, "tasks");
    for (const args of [
      "task create --team=ENG --title=New",
      "task update ENG-2 --team=ENG --title=New",
    ]) {
      const url = await dropFirstAnswer(writer.env.RESOLAY_URL);
      const ran = await runAsync(args.split(" "), {
        ...writer.env,
        RESOLAY_URL: url,
      });
      expect(ran).toMatchObject({ status: 1, stdout: "" });
      expect(JSON.parse(ran.stderr)).not.toHaveProperty("result");
    }
    expect(await api(writer.as, "tasks")).toEqual(before);
  });

  test("task update --team moves the task to the team with that key", async () => {
    const { workspace, admin, miaId, writer } = await taskWriters();
    const { id } = await createProject(workspace, admin, "OPS");
    await setMember(workspace, "OPS", miaId);
    const args = ["task", "update", "ENG-2", "--team", "OPS"];
    const { task } = printed(await runAsync(args, writer.env));
    expect(task).toMatchObject({ identifier: "OPS-1", projectId: id });
  });

  test("the usage names every option of the writing commands", () => {
    const schemas = [CreateTask, UpdateTask, CreateComment];
    const options = schemas.flatMap((each) => Object.keys(optionsOf(each)));
    expect(new Set(writeUsage.match(/(?<=--)[a-z-]+/g))).toEqual(
      new Set([...options, "if-match", "clear-description"]),
    );
  });

  const change = "task update ENG-1";
  test.each([
    ["task create --title=New", "--team KEY"],
    ["task create New --title=A --team=ENG", "--title"],
    [`${change} --team eng`, "at team"],
    [`${change} --project ENG`, "at project"],
    [`${change} --priority=`, "at priority"],
    [`${change} --title none --due-on soon`, '"due-on"'],
    [`${change} --if-match *`, '"if-match"'],
    [`${change} --idempotency-key 鍵`, "idempotency key"],
    [`${change} --title A --title B`, "--title once"],
    [`${change} --duplicate-of ENG-2 --priority 1`, "on its own"],
    [`${change} --description A --description-file -`, "either"],
    [`${change} --description A --clear-description`, "either"],
    [`${change} --description-file - --clear-description`, "either"],
    [`${change} --description=`, "no text in --description"],
    [`${change} --description=\n\t`, "no text in --description"],
    [`${change} --description-file - --handoff-note-file -`, "no UTF-8 text"],
    ["comment create ENG-1 --body-file /dev/null", "no UTF-8 text"],
    ["comment create --body Hi", "one task"],
    ["event list --after=", "--after"],
    ["event list --after 0 --since 2027-01-01T00:00:00Z", "after or since"],
  ])("%s is refused before any request and names %s", (args, part) => {
    const ran = run(args.split(" "), {}, "Text");
    expect(ran).toMatchObject({ status: 2, stdout: "" });
    expect(ran.stderr).toContain(part);
  });
});

const priority = (value: string) => ({
  field: "priority",
  operator: "is",
  values: [value],
});
const mine = { field: "assignee", operator: "is", values: ["me"] };

describe.each([
  { path: "views", flags: [] },
  { path: "workspace-views", flags: ["--workspace"] },
])("saving $path", { timeout: 60_000 }, ({ path, flags }) => {
  const inTeam = path === "views";

  async function writers() {
    const at = await readers();
    const body = {
      name: "Open",
      filter: [priority("1"), mine],
      ...(inTeam && { teamId: at.team.id }),
    };
    const create = (env: Record<string, string>, key: string, input: object) =>
      runAsync(
        ["view", "create", ...flags, "--idempotency-key", key],
        env,
        JSON.stringify(input),
      );
    const update = (
      env: Record<string, string>,
      id: string,
      version: number,
      input: object,
    ) =>
      runAsync(
        ["view", "update", id, ...flags, "--if-match", String(version)],
        env,
        JSON.stringify(input),
      );
    const stored = (as: Credentials, id: string) => at.api(as, `${path}/${id}`);
    return { ...at, body, save: { create, update }, stored };
  }

  test("view create saves a personal view, and view update changes only the fields it names", async () => {
    const { writer, body, save, stored } = await writers();
    const made = saved(await save.create(writer.env, "new", body));
    expect(made).toMatchObject({ ...body, shared: false, version: 1 });
    expect(await stored(writer.as, made.id)).toEqual({
      ...made,
      personalDisplay: {},
    });
    const filter = [priority("2")];
    const next = saved(await save.update(writer.env, made.id, 1, { filter }));
    expect(next).toEqual({
      ...made,
      filter: inTeam ? filter : [...filter, mine],
      personalDisplay: {},
      version: 2,
      updatedAt: expect.any(String),
    });
    expect(await stored(writer.as, made.id)).toEqual(next);
    const both = {
      display: {
        ...next.display,
        ...(inTeam
          ? { taskGrouping: "priority" }
          : { taskGrouping: "none", groupByProject: true }),
      },
      personalDisplay: { layout: inTeam ? "board" : "list" },
    };
    expectRefusal(await save.update(writer.env, made.id, 2, both), "forbidden");
    expect(await stored(writer.as, made.id)).toEqual(next);
    const together = { ...both, saveTogether: true };
    const own = saved(await save.update(writer.env, made.id, 2, together));
    expect(own).toMatchObject({ ...both, version: 3 });
    expect(await stored(writer.as, made.id)).toEqual(own);
    for (const groupByProject of [true, false])
      for (const part of ["display", "personalDisplay"]) {
        const input = { [part]: { groupByProject } };
        expect(await save.update(writer.env, made.id, 3, input)).toMatchObject({
          status: 2,
          stdout: "",
          stderr: expect.stringContaining("groupByProject"),
        });
        expect(await stored(writer.as, made.id)).toEqual(own);
      }
  });

  test("a create repeated after a lost answer saves one view", async () => {
    const { writer, body, save, api } = await writers();
    const url = await dropFirstAnswer(writer.env.RESOLAY_URL);
    const env = { ...writer.env, RESOLAY_URL: url };
    const lost = await save.create(env, "once", body);
    expect(lost).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(lost.stderr)).toEqual({
      title: expect.any(String),
      result: "unknown",
    });
    const before = await api(writer.as, path);
    const repeated = saved(await save.create(env, "once", body));
    expect(before.data).toMatchObject([{ id: repeated.id }]);
    const other = { ...body, name: "Other" };
    expectRefusal(
      await save.create(env, "once", other),
      "idempotency-key-reused",
    );
    expect(await api(writer.as, path)).toEqual(before);
  });

  test("a create whose key is still running is unknown, and no other key is sent", async () => {
    const { workspace, miaId, writer, body, save, api } = await writers();
    const { url, keys } = await relay(writer.env.RESOLAY_URL, (reply) => reply);
    const env = { ...writer.env, RESOLAY_URL: url };
    const first = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, miaId, "change"),
      request: () => save.create(writer.env, "once", body),
      timeout: 15_000,
      beforeCommit: async () => {
        const second = await save.create(env, "once", body);
        expect(second).toMatchObject({ status: 1, stdout: "" });
        expect(JSON.parse(second.stderr)).toMatchObject({
          type: problemType("idempotency-key-in-use"),
          result: "unknown",
        });
        expect(keys).toEqual(["once"]);
      },
    });
    const made = saved(first);
    expect(saved(await save.create(env, "once", body)).id).toBe(made.id);
    expect((await api(writer.as, path)).data).toMatchObject([{ id: made.id }]);
  });

  test("a create answered with 408 or 503 is unknown, and the view was saved once", async () => {
    const { writer, body, save, api } = await writers();
    for (const status of [408, 503]) {
      const key = `status-${status}`;
      const before = (await api(writer.as, path)).data.length;
      const { url, keys } = await relay(writer.env.RESOLAY_URL, () => ({
        status,
        type: "text/html",
        body: "",
      }));
      const env = { ...writer.env, RESOLAY_URL: url };
      const ran = await save.create(env, key, body);
      expect(ran).toMatchObject({ status: 1, stdout: "" });
      expect(JSON.parse(ran.stderr)).toMatchObject({
        status,
        result: "unknown",
      });
      expect(keys).toEqual([key]);
      saved(await save.create(writer.env, key, body));
      expect((await api(writer.as, path)).data).toHaveLength(before + 1);
    }
  });

  test("view list counts the views of a newer server that it skips, and the cursor goes on", async () => {
    const { writer, body, api, create } = await writers();
    for (const name of ["A", "B", "C"])
      await create(writer.as, path, { ...body, name });
    const [newest, middle, oldest] = (await api(writer.as, path)).data;
    const { url } = await relay(writer.env.RESOLAY_URL, (reply) => {
      const page = JSON.parse(reply.body) as { data: { id: string }[] };
      const data = page.data.map((view) =>
        view.id === newest?.id ? { ...view, viewType: "timeline" } : view,
      );
      return { ...reply, body: JSON.stringify({ ...page, data }) };
    });
    const env = { ...writer.env, RESOLAY_URL: url };
    const list = ["view", "list", ...flags, "--limit", "2"];
    const page = await read(list, env);
    expect(page).toEqual({
      data: [middle],
      nextCursor: expect.any(String),
      unreadableCount: 1,
    });
    expect(
      await read([...list, "--cursor", `${page.nextCursor}`], env),
    ).toEqual({ data: [oldest], nextCursor: null });
  });

  test("an update with an old version changes nothing, also after a lost answer", async () => {
    const { writer, body, save, stored, create } = await writers();
    const { id } = await create(writer.as, path, body);
    const url = await dropFirstAnswer(writer.env.RESOLAY_URL);
    const env = { ...writer.env, RESOLAY_URL: url };
    const lost = await save.update(env, id, 1, { name: "Now" });
    expect(lost).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(lost.stderr)).toHaveProperty("result", "unknown");
    const before = await stored(writer.as, id);
    expect(before).toMatchObject({ name: "Now", version: 2 });
    for (const name of ["Now", "Later"])
      expectRefusal(
        await save.update(env, id, 1, { name }),
        "precondition-failed",
        { version: 2 },
      );
    expect(await stored(writer.as, id)).toEqual(before);
  });

  test("a read-only key, an agent and an admin key get no more than the API allows over MCP", async () => {
    const at = await writers();
    const { mia, coder, privileged, body, save, api, create } = at;
    const own = await create(at.writer.as, path, body);
    const agents = await create(coder.as, path, body);
    const before = await api(coder.as, path);
    const beforeMine = await api(mia.as, path);
    const personalDisplay = { layout: "board" };
    const wide = inTeam
      ? { ...body, teamId: at.open.id }
      : { ...body, shared: true };
    const [created, updated, display, widened] = await Promise.all([
      save.create(mia.env, "a", body),
      save.update(mia.env, own.id, 1, { name: "Changed" }),
      save.update(coder.env, agents.id, 1, { personalDisplay }),
      save.create(privileged.env, "b", wide),
    ]);
    for (const ran of [created, updated, display])
      expectRefusal(ran, "forbidden");
    expectRefusal(widened, inTeam ? "not-found" : "forbidden");
    expect(await api(coder.as, path)).toEqual(before);
    expect(await api(mia.as, path)).toEqual(beforeMine);
    expect((await api(privileged.as, path)).data).toEqual([]);
  });
});

const someId = "00000000-0000-4000-8000-000000000000";
const create = ["view", "create", "--idempotency-key", "k"];
const update = ["view", "update", someId, "--if-match", "1"];
const named = '{"name":"Open"}';
test.each([
  [["view", "create", "--workspace"], named, '"idempotency-key"'],
  [["view", "create", "--idempotency-key", ""], named, '"idempotency-key"'],
  [["view", "create", "--idempotency-key", "鍵"], named, "idempotency key"],
  [["view", "update", someId], named, '"if-match"'],
  [["view", "update", someId, "--if-match", "*"], named, '"if-match"'],
  [["view", "update", "..", "--if-match", "1"], named, "at id"],
  [create, named, "at teamId"],
  [[...create, "--workspace"], `{"teamId":"${someId}"}`, '"teamId"'],
  [[...create, "--workspace"], "", "one JSON value"],
  [update, '{"name":', "one JSON value"],
  [update, '{"version":1}', '"version"'],
  [[...update, "--workspace"], '{"name":""}', "at name"],
])(
  "%j with %s is refused before any request and names %s",
  (args, input, part) => {
    const ran = run(args, {}, input);
    expect(ran).toMatchObject({ status: 2, stdout: "" });
    expect(ran.stderr).toContain(part);
  },
);

test.each([
  ["a URL without a scheme", "RESOLAY_URL", "hush.example.test"],
  ["a URL of another scheme", "RESOLAY_URL", "ftp://hush.example.test"],
  ["a URL with a password", "RESOLAY_URL", "http://mia:hush@127.0.0.1"],
  ["a token of two lines", "RESOLAY_TOKEN", "rsp_hush\nhush"],
])("a save with %s is refused before any request", (_, variable, value) => {
  const valid = { RESOLAY_URL: "http://127.0.0.1", RESOLAY_TOKEN: "rsp_x" };
  const ran = run(update, { ...valid, [variable]: value }, named);
  expect(ran).toMatchObject({ status: 2, stdout: "" });
  expect(ran.stderr).toContain(variable);
  expect(ran.stderr).not.toContain("hush");
});

const initiative = ["--idempotency-key", "k", "--if-match", '"1"'];
const planned = `{"name":"Open","goal":"Ship","ownerId":"${someId}","targetOn":"2027-02-01","taskIds":["${someId}"]}`;
const commandSteps: [operationId: string, args: string[], input?: string][] = [
  ["listViews", ["view", "list"]],
  ["getView", ["view", "get", someId]],
  ["createView", create, `{"name":"Open","teamId":"${someId}"}`],
  ["updateView", update, named],
  ["listWorkspaceViews", ["view", "list", "--workspace"]],
  ["getWorkspaceView", ["view", "get", someId, "--workspace"]],
  ["createWorkspaceView", [...create, "--workspace"], named],
  ["updateWorkspaceView", [...update, "--workspace"], named],
  ["listOutcomes", ["project", "list"]],
  ["getOutcome", ["project", "get", someId]],
  ["listTeams", ["team", "list"]],
  ["getTeam", ["team", "get", "ENG"]],
  ["getMe", ["whoami"]],
  ["listTasks", ["task", "list"]],
  ["getTask", ["task", "get", "ENG-1"]],
  ["listComments", ["comment", "list", "ENG-1"]],
  ["listStatuses", ["status", "list", "--team", "ENG"]],
  ["createTask", ["task", "create", "--team", "OPS", "--title", "New"]],
  ["updateTask", ["task", "update", "ENG-1", "--status", someId]],
  ["createComment", ["comment", "create", "ENG-1", "--body-file", "-"], "Hi"],
  ["listInitiatives", ["initiative", "list", "--project", someId]],
  ["getInitiative", ["initiative", "get", someId]],
  [
    "createInitiative",
    ["initiative", "create", "--project", someId, ...initiative],
    planned,
  ],
  ["updateInitiative", ["initiative", "update", someId, ...initiative], named],
  ["listInitiativeTasks", ["initiative", "tasks", someId]],
  ["getInitiativeTask", ["initiative", "task", someId, someId]],
  [
    "saveInitiativeTask",
    ["initiative", "include", someId, someId, ...initiative],
  ],
  [
    "saveInitiativeTask",
    ["initiative", "exclude", someId, someId, ...initiative],
  ],
  ["listInitiativeOutcomes", ["initiative", "projects", someId]],
  ["getInitiativeOutcome", ["initiative", "project", someId, someId]],
  [
    "saveInitiativeOutcome",
    ["initiative", "link", someId, someId, ...initiative],
  ],
  [
    "saveInitiativeOutcome",
    ["initiative", "unlink", someId, someId, ...initiative],
  ],
  ["listMilestones", ["milestone", "list", "--project", someId]],
  ["getMilestone", ["milestone", "get", someId]],
  [
    "createMilestone",
    ["milestone", "create", "--project", someId, ...initiative],
    `{"name":"Beta","targetOn":"2027-02-01","taskIds":["${someId}"]}`,
  ],
  ["updateMilestone", ["milestone", "update", someId, ...initiative], named],
  ["listMilestoneTasks", ["milestone", "tasks", someId]],
  ["getMilestoneTask", ["milestone", "task", someId, someId]],
  [
    "saveMilestoneTask",
    ["milestone", "include", someId, someId, ...initiative],
  ],
  [
    "saveMilestoneTask",
    ["milestone", "exclude", someId, someId, ...initiative],
  ],
  ["listCommitments", ["commitment", "list", "--project", someId]],
  ["getCommitment", ["commitment", "get", someId, "--project", someId]],
  [
    "createCommitment",
    ["commitment", "create", "--project", someId, ...initiative],
    `{"text":"Ship"}`,
  ],
  [
    "settleCommitment",
    ["commitment", "settle", someId, "--project", someId, ...initiative],
    `{"settlement":"Shipped"}`,
  ],
  ["listNotifications", ["notification", "list"]],
  ["updateNotification", ["notification", "mark", someId, "--read"]],
  ["updateComment", ["comment", "edit", someId, "--body", "Hi"]],
  ["deleteComment", ["comment", "delete", someId]],
  ["resolveComment", ["comment", "resolve", someId]],
  ["reopenComment", ["comment", "reopen", someId]],
  ["setCommentReaction", ["comment", "react", someId, "--emoji", "👍"]],
  ["listLabels", ["label", "list"]],
  ["createLabel", ["label", "create", "--name=Bug", "--color=#123456"]],
  ["updateLabel", ["label", "update", someId, "--name", "Bug"]],
  ["listActors", ["user", "list"]],
  ["getActor", ["user", "get", someId]],
  ["getWorkspace", ["workspace", "get"]],
  ["listTemplates", ["template", "list", "--team", "OPS"]],
  ["createOutcome", ["project", "create", "--name=New", "--lead-team=OPS"]],
  ["updateOutcome", ["project", "update", someId, "--if-match", "1"]],
  ["listOutcomeUpdates", ["project", "updates", someId]],
  [
    "createOutcomeUpdate",
    ["project", "post", someId, "--health=onTrack", "--body=Hi"],
  ],
  [
    "editOutcomeUpdate",
    ["project", "edit-post", someId, someId, "--if-match=1", "--body=Hi"],
  ],
  [
    "setOutcomeUpdateReaction",
    ["project", "react", someId, someId, "--emoji", "👍"],
  ],
  ["listEvents", ["event", "list"]],
  ["listActivityTasks", ["task", "report", "--since=2027-01-01T00:00:00Z"]],
  ["reorderTask", ["task", "reorder", someId, "--team=OPS", "--before=none"]],
];

const readableTeam = {
  id: someId,
  key: "OPS",
  name: "Operations",
  agentGuidance: null,
  createdAt: "2027-01-01T00:00:00.000Z",
  visibility: "private",
  myRole: "member",
};

async function refusingApi() {
  const sent: string[] = [];
  const server = createServer((request, response) => {
    const asked = `${request.method} ${request.url?.split("?")[0]}`;
    const route = contractRoutes.find(({ method, path }) => {
      const pattern = path.replace(/\{\w+\}/g, "[^/]+");
      return new RegExp(`^${method} ${pattern}$`, "i").test(asked);
    });
    if (asked === "GET /api/v1/teams/OPS") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(readableTeam));
      return;
    }
    sent.push(route?.operationId ?? asked);
    response.writeHead(403).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  return { sent, env: { RESOLAY_URL: url, RESOLAY_TOKEN: "rsp_synthetic" } };
}

test("every registered command has a step and every step names a registered command", () => {
  const stepped = commandSteps.map(([, args]) => args.slice(0, 2).join(" "));
  expect([...new Set(stepped)].sort()).toEqual(commandNames.toSorted());
});

test.each(commandSteps)(
  "a refused %s from %j sends that one request",
  async (operationId, args, input) => {
    const { sent, env } = await refusingApi();
    const { status } = await runAsync(args, env, input);
    expect({ status, sent }).toEqual({ status: 1, sent: [operationId] });
  },
  20_000,
);

test("every operation that MCP requests has a command", async () => {
  const { sent, env } = await refusingApi();
  const args = [resolay, "mcp"];
  const client = new Client({ name: "recorder", version: "1" });
  onTestFinished(() => client.close());
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args, env }),
  );
  const { resourceTemplates } = await client.listResourceTemplates();
  const kinds = new Set<string>();
  for (const { uriTemplate } of resourceTemplates) {
    const uri = uriTemplate.replace("{key}", "ENG").replace(/\{\w+\}/g, someId);
    kinds.add(new URL(uri).host);
    await expect(client.readResource({ uri })).rejects.toThrow();
  }
  expect(sent).toHaveLength(resourceTemplates.length);
  const listed = ["views", "workspace-views", "outcomes", "teams"];
  for (const kind of kinds)
    await expect(
      client.listResources({ cursor: `${kind}.` }),
    ).rejects.toThrow();
  expect(sent).toHaveLength(resourceTemplates.length + listed.length);
  const olderNamesOfTeams = ["listProjects", "getProject"];
  const withCommand = new Set([
    ...commandSteps.map(([id]) => id),
    ...olderNamesOfTeams,
  ]);
  const withoutCommand = contractRoutes
    .map(({ operationId }) => operationId)
    .filter((id) => sent.includes(id) || !operationsNoStepRequests.includes(id))
    .filter((id) => !withCommand.has(id));
  expect(withoutCommand).toEqual([]);
}, 20_000);
