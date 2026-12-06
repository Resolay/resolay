#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "@resolay/mcp";
import { createClient } from "@resolay/sdk";

const usage = `Usage:
  resolay mcp        Serve the Resolay MCP tools over stdio.
  resolay --help     Show this help.
  resolay --version  Show the version.

resolay mcp reads:
  RESOLAY_URL        The server's URL, such as https://resolay.example.com.
  RESOLAY_TOKEN      An agent token or a personal access token.
`;

class UsageError extends Error {}

function version(): string {
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return version;
}

async function serveMcp(env: NodeJS.ProcessEnv): Promise<void> {
  const { RESOLAY_URL: url, RESOLAY_TOKEN: token } = env;
  if (!url || !token) {
    throw new UsageError(
      "resolay mcp needs RESOLAY_URL and RESOLAY_TOKEN in the environment.",
    );
  }
  const client = createClient({ baseUrl: url, token });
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
  if (!(error instanceof UsageError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
