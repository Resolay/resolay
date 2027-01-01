import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  ActorSummary,
  Comment,
  Me,
  page,
  Status,
  Workspace,
} from "@resolay/schema";
import { describe, expect, onTestFinished, test } from "vitest";
import { listen, send } from "./client.ts";
import {
  addAgentCreatedBy,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { person, postTask } from "./task-fixtures.ts";

const cliPackage = new URL("../../../packages/cli/", import.meta.url);
const resolay = [
  "--conditions=@resolay/source",
  fileURLToPath(new URL("src/main.ts", cliPackage)),
];

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [...resolay, ...args], {
    encoding: "utf8",
    env,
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
      args: [...resolay, "mcp"],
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
    expect(tools).toHaveLength(31);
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
