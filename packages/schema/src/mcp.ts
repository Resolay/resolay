import { createRoute, z } from "@hono/zod-openapi";
import { problemResponse } from "./problem.ts";

const JsonRpcMessage = z.looseObject({});

const jsonRpcBody = {
  content: { "application/json": { schema: JsonRpcMessage } },
};

function mcpEndpointRoute(path: string, tools: string) {
  return createRoute({
    method: "post",
    path,
    description: `Serves ${tools} over the MCP Streamable HTTP transport, without sessions. The body is one MCP JSON-RPC message, sent with \`Accept: application/json, text/event-stream\`. Each tool call is an API call of the caller, under the token's scopes and the caller's permissions.`,
    security: [{ bearerAuth: [] }],
    request: { body: { required: true, ...jsonRpcBody } },
    responses: {
      200: {
        description:
          "The JSON-RPC answer, as `application/json`. A tool the API refuses answers with `isError` and the API's problem.",
        ...jsonRpcBody,
      },
      202: {
        description:
          "The body held only notifications or responses, so there is no answer.",
      },
      401: problemResponse(
        'No `Authorization` header, or a bearer that is not a live personal access token or agent access token. The answer carries a `WWW-Authenticate: Bearer` challenge with a `resource_metadata` URL and the scopes of the endpoint, and `error="invalid_token"` when a credential was presented. A session cookie is never accepted.',
      ),
      403: problemResponse(
        "An `Origin` header other than the server's public URL.",
      ),
      405: {
        description:
          "A method other than POST. The answer carries `Allow: POST` and a JSON-RPC error.",
        ...jsonRpcBody,
      },
    },
  });
}

export const mcpRoute = mcpEndpointRoute("/mcp", "every Resolay MCP tool");

export const mcpReadOnlyRoute = mcpEndpointRoute(
  "/mcp/readonly",
  "the Resolay MCP tools that only read",
);
