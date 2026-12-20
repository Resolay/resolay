#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "@resolay/mcp";
import { createClient, EnvironmentError } from "@resolay/sdk";
import { mcpClientOptionsFromEnv } from "./mcp-client.ts";

const usage = `Usage:
  resolay mcp        Serve the Resolay MCP tools over stdio.
  resolay --help     Show this help.
  resolay --version  Show the version.

resolay mcp reads RESOLAY_URL, and RESOLAY_TOKEN or the agent's client pair:
  RESOLAY_URL            The server's URL, such as https://resolay.example.test.
  RESOLAY_TOKEN          A person's personal access token, rsp_…
  RESOLAY_CLIENT_ID      An agent's client ID.
  RESOLAY_CLIENT_SECRET  The agent's client secret, rss_…
  RESOLAY_HEADERS        Extra request headers, name=value pairs separated by
                         commas, for a server behind an access proxy.
`;

class UsageError extends Error {}

function version(): string {
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return version;
}

async function serveMcp(env: NodeJS.ProcessEnv): Promise<void> {
  const client = createClient(mcpClientOptionsFromEnv(env));
  await createMcpServer(client).connect(new StdioServerTransport());
}

async function main(argv: readonly string[]): Promise<void> {
  switch (argv.length === 1 ? argv[0] : undefined) {
    case "mcp":
      return serveMcp(process.env);
    case "--help":
      process.stdout.write(usage);
      return;
    case "--version":
      process.stdout.write(`${version()}\n`);
      return;
    default:
      throw new UsageError(usage.trimEnd());
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UsageError || error instanceof EnvironmentError)) {
    throw error;
  }
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
