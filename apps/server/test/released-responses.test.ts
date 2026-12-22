import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ChatTarget } from "@resolay/schema";
import { expect, onTestFinished, test } from "vitest";
import type { z } from "zod";
import { database } from "../src/db/client.ts";
import { fanOut } from "../src/events/dispatcher.ts";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { startReceiver } from "./receiver.ts";
import { person } from "./task-fixtures.ts";

type ReleasedRoute = {
  method: string;
  path: string;
  responses: Record<
    number,
    {
      content?: Record<string, { schema: z.ZodType }>;
    }
  >;
};

async function releasedRoutes(): Promise<ReleasedRoute[]> {
  const schemaDirectory = fileURLToPath(
    new URL("../../../packages/schema/", import.meta.url),
  );
  const directory = mkdtempSync(join(schemaDirectory, ".released-responses-"));
  onTestFinished(() => rmSync(directory, { recursive: true }));
  const source = "v0.4.0:packages/schema/src";
  const files = execFileSync(
    "git",
    ["ls-tree", "--full-tree", "--name-only", "-z", source],
    {
      cwd: schemaDirectory,
      encoding: "utf8",
    },
  )
    .split("\0")
    .filter((file) => file.endsWith(".ts"));
  expect(files).toContain("index.ts");
  for (const file of files) {
    writeFileSync(
      join(directory, file),
      execFileSync("git", ["show", `${source}/${file}`], {
        cwd: schemaDirectory,
      }),
    );
  }
  const { contractRoutes } = (await import(join(directory, "index.ts"))) as {
    contractRoutes: ReleasedRoute[];
  };
  return contractRoutes;
}

test("released response schemas parse live Team fields and webhook subscriptions", async () => {
  const routes = await releasedRoutes();
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const project = await createProject(workspace, admin, "ENG");
  const reader = await person(workspace, "reader");
  const agent = await addAgent(workspace, "worker");
  await setMember(workspace, project.key, reader.id);
  const receiver = await startReceiver();

  async function check(
    method: string,
    path: string,
    status: number,
    body?: unknown,
    as: Credentials = admin,
  ) {
    const response = await send(app, method, `/api/v1${path}`, { as, body });
    expect(response.status, `${method} ${path}`).toBe(status);
    const pathname = `/api/v1${path.split("?")[0]}`;
    const route = routes.find(
      (route) =>
        route.method === method.toLowerCase() &&
        new RegExp(`^${route.path.replaceAll(/\{[^}]+\}/g, "[^/]+")}$`).test(
          pathname,
        ),
    );
    const schema =
      route?.responses[status]?.content?.["application/json"]?.schema;
    if (!schema)
      throw new Error(`No released schema for ${method} ${pathname} ${status}`);
    const parsed = schema.safeParse(response.body);
    expect(
      parsed.success,
      `${method} ${path}: ${parsed.error?.message ?? ""}`,
    ).toBe(true);
    return response.body as {
      id: string;
      secret?: string;
      task: { id: string };
      data: { id: string }[];
    };
  }

  await check("GET", "/me", 200);
  await check("GET", "/me", 200, undefined, await agentToken(workspace, agent));
  const { task } = await check("POST", "/tasks", 201, {
    teamId: project.id,
    title: "Assigned task",
    assigneeId: reader.id,
  });
  const taskPath = `/tasks/${task.id}`;
  await check("GET", "/tasks?team=ENG", 200);
  await check("GET", `${taskPath}?include=graph`, 200);
  await check("GET", `${taskPath}/graph`, 200);
  await check("PATCH", taskPath, 200, { title: "Updated task" });
  await check("POST", `${taskPath}/archive`, 200);
  await check("POST", `${taskPath}/restore`, 200);

  await fanOut(database(workspace.pool));
  const inbox = await check(
    "GET",
    "/notifications",
    200,
    undefined,
    reader.credentials,
  );
  expect(inbox.data).toHaveLength(1);
  await check(
    "PATCH",
    `/notifications/${inbox.data[0]?.id}`,
    200,
    { read: true },
    reader.credentials,
  );

  const team = "/projects/ENG";
  const status = await check("POST", `${team}/statuses`, 201, {
    name: "Review",
    type: "started",
    color: "#6699cc",
  });
  await check("PATCH", `/statuses/${status.id}`, 200, { name: "Reviewed" });
  await check("GET", `${team}/statuses`, 200);
  const channel = await check("POST", `${team}/chat-integrations`, 201, {
    target: ChatTarget.options[0],
    url: receiver.url,
  });
  await check("GET", `${team}/chat-integrations`, 200);
  await check("POST", "/me/chat-integrations", 201, {
    target: ChatTarget.options[0],
    url: receiver.url,
    mentions: true,
  });
  await check("GET", "/me/chat-integrations", 200);
  await check("PATCH", `/chat-integrations/${channel.id}`, 200, {
    disabledReason: "paused",
  });

  const group = await check("POST", "/label-groups", 201, {
    name: "Group",
    teamId: project.id,
  });
  await check("PATCH", `/label-groups/${group.id}`, 200, {
    name: "Renamed group",
  });
  await check("GET", "/label-groups?team=ENG", 200);
  const label = await check("POST", "/labels", 201, {
    name: "Label",
    color: "#6699cc",
    groupId: group.id,
    teamId: project.id,
  });
  await check("PATCH", `/labels/${label.id}`, 200, { name: "Renamed label" });
  await check("GET", "/labels?team=ENG", 200);

  const preferences = await check("POST", "/view-preferences", 201, {
    type: "user",
    viewType: "allTasks",
    team: project.key,
    preferences: {},
  });
  await check("PATCH", `/view-preferences/${preferences.id}`, 200, {
    preferences: { layout: "board" },
  });
  await check("GET", "/view-preferences?viewType=allTasks&team=ENG", 200);

  const hook = await check("POST", "/webhooks", 201, {
    url: receiver.url,
    filter: { teamIds: [project.id] },
  });
  expect(hook.secret).toBeTypeOf("string");
  await check("GET", "/webhooks", 200);
  const hookPath = `/webhooks/${hook.id}`;
  await check("GET", hookPath, 200);
  await check("PATCH", hookPath, 200, { filter: { teamIds: [] } });
  const rotated = await check("POST", `${hookPath}/rotate-secret`, 200);
  expect(rotated.secret).toBeTypeOf("string");
  expect(rotated.secret).not.toBe(hook.secret);

  const customHeaders = [
    { name: "X-Fake-Released", value: "fake-released-header-value" },
  ];
  const withHeaders = await check("POST", "/webhooks", 201, {
    url: receiver.url,
    customHeaders,
  });
  const withHeadersPath = `/webhooks/${withHeaders.id}`;
  const listed = await check("GET", "/webhooks", 200);
  expect(listed.data).toContainEqual(
    expect.objectContaining({
      id: withHeaders.id,
      customHeaders: [{ name: "X-Fake-Released" }],
    }),
  );
  await check("GET", withHeadersPath, 200);
  await check("PATCH", withHeadersPath, 200, {
    url: receiver.url,
    customHeaders,
  });
  await check("POST", `${withHeadersPath}/rotate-secret`, 200);

  const agentWebhook = `/agents/${agent.id}/webhook`;
  await check("PUT", agentWebhook, 201, { url: receiver.url });
  await check("PUT", agentWebhook, 200, { url: receiver.url });
  await check("PUT", agentWebhook, 200, { url: receiver.url, customHeaders });
  await check("GET", agentWebhook, 200);
  await check("GET", "/events?limit=500", 200);
}, 30_000);
