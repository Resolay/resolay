import type { OpenAPIHono } from "@hono/zod-openapi";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer } from "@resolay/mcp";
import { mcpReadOnlyRoute, mcpRoute } from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import type { Context } from "hono";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, callerOfBearer } from "../caller.ts";
import { problem } from "../problem.ts";

const endpoints = [
  { path: mcpRoute.path, readOnly: false, scope: "read write" },
  { path: mcpReadOnlyRoute.path, readOnly: true, scope: "read" },
] as const;

type Endpoint = (typeof endpoints)[number];

const forwardedHeaders = ["user-agent", "x-forwarded-for"];

const methodNotAllowed = {
  jsonrpc: "2.0",
  error: { code: -32000, message: "Method not allowed." },
  id: null,
};

function unauthenticated(
  c: Context<AppEnv>,
  publicUrl: URL,
  endpoint: Endpoint,
  presented: boolean,
): Response {
  const challenge = [
    'Bearer realm="resolay"',
    `resource_metadata="${publicUrl.origin}/.well-known/oauth-protected-resource${endpoint.path}"`,
    `scope="${endpoint.scope}"`,
    ...(presented ? ['error="invalid_token"'] : []),
  ];
  c.header("www-authenticate", challenge.join(", "));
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
        return unauthenticated(c, publicUrl, endpoint, false);
      }
      if (!(await callerOfBearer(db, authorization))) {
        return unauthenticated(c, publicUrl, endpoint, true);
      }
      const client = createClient({
        baseUrl: publicUrl.origin,
        fetch: async (input, init) =>
          app.fetch(new Request(input, init), c.env),
        headers: { ...forwarded(c), authorization },
      });
      const server = createMcpServer(client, { readOnly: endpoint.readOnly });
      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      await server.connect(transport);
      try {
        return await transport.handleRequest(c.req.raw);
      } finally {
        await server.close();
      }
    });
  }
}
