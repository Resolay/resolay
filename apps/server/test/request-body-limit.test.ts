import { once } from "node:events";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { serve } from "@hono/node-server";
import { problemMediaType, problemType } from "@resolay/schema";
import { expect, onTestFinished, test } from "vitest";
import {
  defaultRequestBodyMaxBytes,
  oauthFormBodyMaxBytes,
} from "../src/http/request-body-limit.ts";
import type { TestApp } from "./client.ts";
import {
  createProject,
  personalToken,
  requestToken,
  setUpWorkspace,
} from "./fixtures.ts";
import { postTask } from "./task-fixtures.ts";

const mebibyte = 1024 * 1024;
const floodBytes = 32 * mebibyte;

const bodyTooLarge = (maxBytes: number) => ({
  type: problemType("body-too-large"),
  title: "Request body too large",
  status: 413,
  maxBytes,
});

type Flooded = {
  status: number;
  mediaType: string | undefined;
  body: unknown;
  bytesServerRead: number;
};

async function flood(
  app: TestApp,
  path: string,
  framing: "content-length" | "chunked",
): Promise<Flooded> {
  const sockets: Socket[] = [];
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  server.on("connection", (socket: Socket) => sockets.push(socket));
  await once(server, "listening");
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const { port } = server.address() as AddressInfo;
  const chunk = Buffer.alloc(mebibyte, "a");
  const answer = await new Promise<Omit<Flooded, "bytesServerRead">>(
    (resolve, reject) => {
      let answered = false;
      const request = http.request(
        `http://127.0.0.1:${port}${path}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(framing === "content-length"
              ? { "content-length": floodBytes }
              : { "transfer-encoding": "chunked" }),
          },
        },
        (response) => {
          answered = true;
          const parts: Buffer[] = [];
          response.on("data", (part: Buffer) => parts.push(part));
          response.on("end", () => {
            request.destroy();
            resolve({
              status: response.statusCode ?? 0,
              mediaType: response.headers["content-type"],
              body: JSON.parse(Buffer.concat(parts).toString("utf8")),
            });
          });
        },
      );
      request.on("error", (error) => {
        if (!answered) reject(error);
      });
      let sent = 0;
      const pump = () => {
        while (!answered && sent < floodBytes) {
          sent += chunk.length;
          if (!request.write(chunk)) {
            request.once("drain", pump);
            return;
          }
        }
        if (!answered) request.end();
      };
      pump();
    },
  );
  await Promise.all(
    sockets.map((socket) => socket.destroyed || once(socket, "close")),
  );
  return {
    ...answer,
    bytesServerRead: sockets.reduce((sum, socket) => sum + socket.bytesRead, 0),
  };
}

test("an anonymous JSON body over the limit to POST /api/v1/auth/login is refused with 413 before it is buffered", async () => {
  const workspace = await setUpWorkspace();
  const flooded = await flood(
    workspace.app,
    "/api/v1/auth/login",
    "content-length",
  );
  expect(flooded).toMatchObject({
    status: 413,
    mediaType: problemMediaType,
    body: bodyTooLarge(defaultRequestBodyMaxBytes),
  });
  expect(flooded.bytesServerRead).toBeLessThan(floodBytes);
});

test("a chunked body without Content-Length is refused with 413 once it passes the limit", async () => {
  const workspace = await setUpWorkspace();
  const flooded = await flood(workspace.app, "/api/v1/auth/login", "chunked");
  expect(flooded).toMatchObject({
    status: 413,
    body: bodyTooLarge(defaultRequestBodyMaxBytes),
  });
  expect(flooded.bytesServerRead).toBeLessThan(floodBytes);
});

test("a Content-Length over the limit is refused without reading the body", async () => {
  const workspace = await setUpWorkspace();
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
  const response = await workspace.app.request("/api/v1/auth/login", {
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
  const workspace = await setUpWorkspace();
  const response = await workspace.app.request("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: `"${"a".repeat(defaultRequestBodyMaxBytes - 2)}"`,
  });
  expect(response.status).toBe(400);
});

test("a task description of the longest allowed length in four-byte characters is accepted, written raw or fully escaped", async () => {
  const workspace = await setUpWorkspace();
  const project = await createProject(workspace, workspace.admin, "ENG");
  const description = "😀".repeat(50_000);
  expect(description).toHaveLength(100_000);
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
  const escapedDescription = "\\ud83d\\ude00".repeat(50_000);
  const escaped = await workspace.app.request("/api/v1/tasks", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token.secret}`,
    },
    body: `{"projectId":"${project.id}","title":"Escaped","description":"${escapedDescription}"}`,
  });
  expect(escaped.status).toBe(201);
});

test("a form over the OAuth limit to POST /oauth/token is refused with 413", async () => {
  const workspace = await setUpWorkspace();
  const sent = await requestToken(
    workspace,
    { clientId: "unknown", clientSecret: "unknown" },
    {
      grant_type: "client_credentials",
      scope: "a".repeat(oauthFormBodyMaxBytes),
    },
  );
  expect(sent.status).toBe(413);
  expect(sent.headers.get("content-type")).toBe(problemMediaType);
  expect(sent.body).toEqual(bodyTooLarge(oauthFormBodyMaxBytes));
});
