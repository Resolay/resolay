import { type ClientOptions, clientOptionsFromEnv } from "@resolay/sdk";

export function mcpClientOptionsFromEnv(env: NodeJS.ProcessEnv): ClientOptions {
  const options = clientOptionsFromEnv(env);
  const headers = new Headers(options.headers);
  headers.set("Resolay-Client", "mcp");
  return { ...options, headers: Object.fromEntries(headers) };
}
