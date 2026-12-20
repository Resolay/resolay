import type { McpEndpoint } from "@resolay/schema";
import type { Credentials, TestApp } from "./client.ts";

export function toolCall(name: string, args: Record<string, unknown> = {}) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  };
}

export async function postMcp(
  app: TestApp,
  endpoint: McpEndpoint,
  as: Credentials,
  message: object = toolCall("whoami"),
): Promise<Response> {
  return await app.request(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(as.kind === "token" ? { authorization: `Bearer ${as.secret}` } : {}),
    },
    body: JSON.stringify(message),
  });
}

export async function whoamiOver(
  app: TestApp,
  endpoint: McpEndpoint,
  as: Credentials,
): Promise<{ status: number; id: unknown; challenge: string | null }> {
  const response = await postMcp(app, endpoint, as);
  const body = (await response.json()) as {
    result?: { structuredContent?: { id?: unknown } };
  };
  return {
    status: response.status,
    id: body.result?.structuredContent?.id,
    challenge: response.headers.get("www-authenticate"),
  };
}
