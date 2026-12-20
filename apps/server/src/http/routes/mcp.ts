import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  readRequestBody,
  requestBodyTooLargeMessage,
} from "@modelcontextprotocol/sdk/server/requestBody.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isJsonContentType } from "@modelcontextprotocol/sdk/shared/mediaType.js";
import { createMcpServer } from "@resolay/mcp";
import { mcpReadOnlyRoute, mcpRoute } from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import type { Context } from "hono";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, callerOfBearer } from "../caller.ts";
import { problem } from "../problem.ts";

const endpoints = [
  { path: mcpRoute.path, readOnly: false },
  { path: mcpReadOnlyRoute.path, readOnly: true },
] as const;

const challenge = 'Bearer realm="resolay"';
const invalidTokenChallenge = `${challenge}, error="invalid_token"`;

const forwardedHeaders = ["user-agent", "x-forwarded-for"];

function refusal(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

const methodNotAllowed = refusal(-32000, "Method not allowed.");
const notAcceptable = refusal(
  -32000,
  "Not Acceptable: Client must accept both application/json and text/event-stream",
);
const unsupportedMediaType = refusal(
  -32000,
  "Unsupported Media Type: Content-Type must be application/json",
);
const bodyTooLarge = refusal(
  -32000,
  requestBodyTooLargeMessage(DEFAULT_MAX_REQUEST_BODY_SIZE),
);
const notJson = refusal(-32700, "Parse error: Invalid JSON");
const batchRefused = refusal(
  -32600,
  "Invalid Request: Send one message per request.",
);

async function oneMessageOf(
  c: Context<AppEnv>,
): Promise<{ message: unknown } | { refused: Response }> {
  const accept = c.req.header("accept");
  if (
    !accept?.includes("application/json") ||
    !accept.includes("text/event-stream")
  ) {
    return { refused: c.json(notAcceptable, 406) };
  }
  if (!isJsonContentType(c.req.header("content-type") ?? null)) {
    return { refused: c.json(unsupportedMediaType, 415) };
  }
  const body = await readRequestBody(c.req.raw, DEFAULT_MAX_REQUEST_BODY_SIZE);
  if (body.tooLarge) return { refused: c.json(bodyTooLarge, 413) };
  let message: unknown;
  try {
    message = JSON.parse(body.text);
  } catch {
    return { refused: c.json(notJson, 400) };
  }
  return Array.isArray(message)
    ? { refused: c.json(batchRefused, 400) }
    : { message };
}

function unauthenticated(c: Context<AppEnv>, challenged: string): Response {
  c.header("www-authenticate", challenged);
  return problem(c, "unauthenticated");
}

function forwarded(c: Context<AppEnv>): Record<string, string> {
  return Object.fromEntries(
    forwardedHeaders.flatMap((name) => {
      const value = c.req.header(name);
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

export function registerMcpRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl }: AppDependencies,
): void {
  for (const endpoint of endpoints) {
    app.all(endpoint.path, async (c) => {
      if (c.req.method !== "POST") {
        return c.json(methodNotAllowed, 405, { allow: "POST" });
      }
      const origin = c.req.header("origin");
      if (origin !== undefined && origin !== publicUrl.origin) {
        return problem(c, "origin-mismatch");
      }
      const authorization = c.req.header("authorization");
      if (authorization === undefined) {
        return unauthenticated(c, challenge);
      }
      if (!(await callerOfBearer(db, authorization, endpoint.path))) {
        return unauthenticated(c, invalidTokenChallenge);
      }
      const body = await oneMessageOf(c);
      if ("refused" in body) return body.refused;
      const client = createClient({
        baseUrl: publicUrl.origin,
        fetch: async (input, init) =>
          app.fetch(new Request(input, init), {
            ...c.env,
            mcpEndpoint: endpoint.path,
          }),
        headers: { ...forwarded(c), authorization },
      });
      const server = createMcpServer(client, { readOnly: endpoint.readOnly });
      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      await server.connect(transport);
      try {
        return await transport.handleRequest(c.req.raw, {
          parsedBody: body.message,
        });
      } finally {
        await server.close();
      }
    });
  }
}
