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
  addAgent,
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

describe("the resolay CLI", () => {
  test("resolay mcp serves the tools over stdio with RESOLAY_URL and RESOLAY_TOKEN", async () => {
    const workspace = await setUpWorkspace();
    const mia = await person(workspace, "mia");
    const coder = await addAgent(workspace, "coder", mia.credentials);
    const project = await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", coder.id);
    await postTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Parse the fixtures",
    });
    const asCoder = await agentToken(workspace, coder.id);
    if (asCoder.kind !== "token") throw new Error(asCoder.kind);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [...resolay, "mcp"],
      env: {
        RESOLAY_URL: `${await listen(workspace.app)}/`,
        RESOLAY_TOKEN: asCoder.secret,
      },
      stderr: "pipe",
    });
    const errors: Error[] = [];
    const mcp = new Client({ name: "test", version: "0.0.0" });
    mcp.onerror = (error) => errors.push(error);
    await mcp.connect(transport);
    onTestFinished(() => mcp.close());

    const { tools } = await mcp.listTools();
    expect(tools).toHaveLength(16);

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
    const [backlog] = (
      (
        await send(workspace.app, "GET", "/api/v1/projects/ENG/statuses", {
          as: asCoder,
        })
      ).body as { data: unknown[] }
    ).data.map((status) => Status.parse(status));
    expect(
      jsonOf(
        (await mcp.callTool({
          name: "get_task_status",
          arguments: { project: "ENG", name: backlog?.name },
        })) as CallToolResult,
      ),
    ).toEqual(backlog);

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

  test("resolay --help prints the usage", () => {
    const ran = run(["--help"]);
    expect(ran.status).toBe(0);
    for (const word of [
      "resolay mcp",
      "--help",
      "--version",
      "RESOLAY_URL",
      "RESOLAY_TOKEN",
    ]) {
      expect(ran.stdout).toContain(word);
    }
    expect(ran.stderr).toBe("");
  });

  test("resolay --version prints the package version", () => {
    const { version } = JSON.parse(
      readFileSync(new URL("package.json", cliPackage), "utf8"),
    ) as { version: string };
    const ran = run(["--version"]);
    expect(ran.status).toBe(0);
    expect(ran.stdout).toBe(`${version}\n`);
  });

  test("resolay mcp without RESOLAY_URL or RESOLAY_TOKEN exits non-zero with one line on stderr", () => {
    for (const env of [
      {},
      { RESOLAY_URL: "http://127.0.0.1:1" },
      { RESOLAY_TOKEN: "secret" },
    ]) {
      const ran = run(["mcp"], env);
      expect(ran.status).not.toBe(0);
      expect(ran.stdout).toBe("");
      expect(ran.stderr.trimEnd().split("\n")).toHaveLength(1);
    }
  });

  test("an unknown command prints the usage on stderr and exits non-zero", () => {
    const ran = run(["serve"]);
    expect(ran.status).not.toBe(0);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("resolay mcp");
  });
});
