import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, createConnection, type Socket } from "node:net";
import { serve } from "@hono/node-server";
import {
  CreateTask,
  HandoffNote,
  Label,
  problemMediaType,
  problemType,
  TaskTitle,
  TaskWriteResult,
} from "@resolay/schema";
import { expect, onTestFinished, test } from "vitest";
import {
  defaultRequestBodyMaxBytes,
  oauthFormBodyMaxBytes,
} from "../src/http/request-body-limit.ts";
import { appFor, send, sendForm, type TestApp } from "./client.ts";
import { createDatabase } from "./database.ts";
import {
  adminId,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { newTask, person, postTask } from "./task-fixtures.ts";

const bodyTooLarge = (maxBytes: number) => ({
  type: problemType("body-too-large"),
  title: "Request body too large",
  status: 413,
  maxBytes,
});

function chunk(bytes: number): string {
  return `${bytes.toString(16)}\r\n${"a".repeat(bytes)}\r\n`;
}

async function unfinishedRequest(
  app: TestApp,
  framing: "content-length" | "chunked",
  {
    path = "/api/v1/auth/login",
    contentType = "application/json",
    maxBytes = defaultRequestBodyMaxBytes,
    writeAfterResponse = true,
  } = {},
) {
  const host = "127.0.0.1";
  const server = serve({ fetch: app.fetch, hostname: host, port: 0 });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const connection = once(server, "connection");
  const client = createConnection({ host, port, allowHalfOpen: true });
  onTestFinished(() => {
    client.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const [socket] = (await connection) as [Socket];
  const serverClosed = once(socket, "close");
  let response = "";
  let continuedWriting = false;
  const serverEnded = once(client, "end", {
    signal: AbortSignal.timeout(2000),
  }).catch((error: unknown) => {
    if (
      !continuedWriting ||
      !(error instanceof Error && "code" in error && error.code === "EPIPE")
    ) {
      throw error;
    }
  });
  client.setEncoding("utf8").on("data", (data: string) => {
    response += data;
    if (
      framing === "chunked" &&
      writeAfterResponse &&
      !continuedWriting &&
      response.includes("\r\n\r\n")
    ) {
      continuedWriting = true;
      client.write(chunk(512 * 1024));
    }
  });
  client.write(
    [
      `POST ${path} HTTP/1.1`,
      `Host: ${host}:${port}`,
      "Connection: keep-alive",
      `Content-Type: ${contentType}`,
      framing === "content-length"
        ? `Content-Length: ${maxBytes + 1}`
        : "Transfer-Encoding: chunked",
      "",
      "",
    ].join("\r\n"),
  );
  if (framing === "chunked") client.write(chunk(maxBytes + 1));
  await Promise.all([serverEnded, serverClosed]);
  const [head, body] = response.split("\r\n\r\n");
  assert(head !== undefined && body !== undefined);
  return {
    head,
    body: JSON.parse(body),
    bytesServerRead: socket.bytesRead,
    continuedWriting,
  };
}

test("an oversized Content-Length gets 413 and closes the connection before the client sends the body", async () => {
  const app = appFor(await createDatabase());
  const { head, body, bytesServerRead } = await unfinishedRequest(
    app,
    "content-length",
  );
  expect(head).toMatch(/^HTTP\/1\.1 413 /);
  expect(head.toLowerCase().split("\r\n")).toContain(
    `content-type: ${problemMediaType}`,
  );
  expect(head.toLowerCase().split("\r\n")).toContain("connection: close");
  expect(body).toEqual(bodyTooLarge(defaultRequestBodyMaxBytes));
  expect(bytesServerRead).toBeLessThan(16_384);
});

test("an oversized chunked body gets 413 before it ends and the server closes the connection within 2176 KiB read even when the client keeps writing", async () => {
  const app = appFor(await createDatabase());
  const { head, body, bytesServerRead, continuedWriting } =
    await unfinishedRequest(app, "chunked");
  expect(head).toMatch(/^HTTP\/1\.1 413 /);
  expect(head.toLowerCase().split("\r\n")).toContain("connection: close");
  expect(body).toEqual(bodyTooLarge(defaultRequestBodyMaxBytes));
  expect(continuedWriting).toBe(true);
  expect(bytesServerRead).toBeLessThanOrEqual(2_228_224);
});

test("the SAML ACS closes an unfinished chunked POST just over 256 KiB with a 413 problem", async () => {
  const database = await createDatabase();
  const maxBytes = 256 * 1024;
  const { head, body, bytesServerRead } = await unfinishedRequest(
    appFor(database),
    "chunked",
    {
      path: "/api/v1/auth/saml/corp/acs",
      contentType: "application/x-www-form-urlencoded",
      maxBytes,
      writeAfterResponse: false,
    },
  );
  expect(head).toMatch(/^HTTP\/1\.1 413 /);
  expect(head.toLowerCase().split("\r\n")).toContain("connection: close");
  expect(body).toEqual(bodyTooLarge(maxBytes));
  expect(bytesServerRead).toBeLessThanOrEqual(maxBytes + 1024);
});

test("a Content-Length over the limit is refused without reading the body", async () => {
  const app = appFor(await createDatabase());
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(defaultRequestBodyMaxBytes + 1));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const response = await app.request("/api/v1/auth/login", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(defaultRequestBodyMaxBytes + 1),
    },
    body,
    duplex: "half",
  } as RequestInit);
  expect(response.status).toBe(413);
  expect(pulls).toBe(0);
});

test("a body of exactly the limit is read and judged by the route", async () => {
  const app = appFor(await createDatabase());
  const response = await app.request("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: `"${"a".repeat(defaultRequestBodyMaxBytes - 2)}"`,
  });
  expect(response.status).toBe(400);
});

function longestText({ maxLength }: { maxLength: number | null }): string {
  assert(maxLength !== null);
  return "😀".repeat(maxLength);
}

function escapedJson(body: object): string {
  return JSON.stringify(body).replace(
    /[\u0080-\uffff]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

test("a task description of the longest allowed length in four-byte characters is accepted, written raw or fully escaped", {
  timeout: 20_000,
}, async () => {
  const workspace = await setUpWorkspace();
  const project = await createProject(workspace, workspace.admin, "ENG");
  const description = longestText(CreateTask.shape.description.unwrap());
  const raw = await postTask(workspace, workspace.admin, {
    projectId: project.id,
    title: "Raw",
    description,
  });
  expect(raw.status, JSON.stringify(raw.body)).toBe(201);

  const token = await personalToken(workspace, workspace.admin, [
    "read",
    "tasks:write",
  ]);
  const escaped = await workspace.app.request("/api/v1/tasks", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token.secret}`,
    },
    body: escapedJson({ projectId: project.id, title: "Escaped", description }),
  });
  expect(escaped.status).toBe(201);
});

test("the largest bounded task update is accepted with every text field at its fully escaped maximum", {
  timeout: 180_000,
}, async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const project = await createProject(workspace, admin, "ENG");
  const task = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Task",
  });
  const parent = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Parent",
  });
  const upstream = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Upstream",
  });
  const downstream = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Downstream",
  });
  const delegate = await person(workspace, "delegate");
  await setMember(workspace, project.key, delegate.id);
  const label = await send(app, "POST", "/api/v1/labels", {
    as: admin,
    body: { name: "Work", color: "#f2994a" },
  });
  const labelId = Label.parse(label.body).id;
  const token = await personalToken(workspace, admin, ["read", "tasks:write"]);
  const title = longestText(TaskTitle);
  const description = longestText(CreateTask.shape.description.unwrap());
  const handoffNote = longestText(HandoffNote);
  const response = await app.request(`/api/v1/tasks/${task.id}`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token.secret}`,
    },
    body: escapedJson({
      projectId: project.id,
      title,
      description,
      handoffNote,
      statusId: task.statusId,
      priority: 4,
      assigneeId: await adminId(workspace),
      delegateId: delegate.id,
      parentId: parent.id,
      dueOn: "2026-12-31",
      labelIds: Array.from({ length: 50 }, () => labelId),
      blocks: Array.from({ length: 50 }, () => downstream.id),
      blockedBy: Array.from({ length: 50 }, () => upstream.id),
      removeBlocks: Array.from({ length: 50 }, () => downstream.id),
      removeBlockedBy: Array.from({ length: 50 }, () => upstream.id),
    }),
  });
  expect(response.status).toBe(200);
  const result = TaskWriteResult.parse(await response.json());
  expect(result.task.title).toBe(title);
  expect(result.task.description).toBe(description);
  expect(result.change?.handoff?.body).toBe(handoffNote);
});

test.each([
  { path: "/oauth/token", field: "scope" },
  { path: "/oauth/revoke", field: "token" },
])(
  "an oversized form to POST $path gets 413 with Cache-Control no-store and Pragma no-cache",
  async ({ path, field }) => {
    const db = await createDatabase();
    onTestFinished(() => closePool(db.pool));
    const app = appFor(db);
    const sent = await sendForm(app, path, {
      [field]: "a".repeat(oauthFormBodyMaxBytes),
    });
    expect(sent.status).toBe(413);
    expect(sent.headers.get("content-type")).toBe(problemMediaType);
    expect(sent.headers.get("connection")).toBe("close");
    expect(sent.headers.get("cache-control")).toBe("no-store");
    expect(sent.headers.get("pragma")).toBe("no-cache");
    expect(sent.headers.has("x-ratelimit-requests-limit")).toBe(true);
    expect(sent.body).toEqual(bodyTooLarge(oauthFormBodyMaxBytes));
  },
);
