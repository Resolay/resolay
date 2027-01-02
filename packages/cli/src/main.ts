#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "@resolay/mcp";
import { createClient, EnvironmentError } from "@resolay/sdk";
import { UsageError } from "./command-input.ts";
import { commandUsage, runCommand } from "./commands.ts";
import { mcpClientOptionsFromEnv } from "./mcp-client.ts";

const usage = `Usage:
  resolay mcp        Serve the Resolay MCP tools over stdio.
${commandUsage}
  resolay --help     Show this help.
  resolay --version  Show the version.

Every command except mcp prints one page or item as JSON.
"unreadableCount" in a page counts items that this version cannot read.
The view, initiative, milestone and commitment commands that create, update or
settle read the fields to save as JSON from standard input.
FILE is a path, or - for standard input. An omitted option changes nothing.
An error with "result":"unknown" means the change may have been saved. Repeat a
create, post or settle, a task, initiative or milestone update, include,
exclude, link or unlink with the same key and input within 24 hours. label
create takes no key: list the labels before you create again. Read the item
again before you repeat a write without a key.

Commands that contact the server read RESOLAY_URL, and RESOLAY_TOKEN or the
agent's client pair:
  RESOLAY_URL            The server's URL, such as https://resolay.example.test.
  RESOLAY_TOKEN          A person's personal access token, rsp_…
  RESOLAY_CLIENT_ID      An agent's client ID.
  RESOLAY_CLIENT_SECRET  The agent's client secret, rss_…
  RESOLAY_HEADERS        Extra request headers, name=value pairs separated by
                         commas, for a server behind an access proxy.
`;

function version(): string {
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return version;
}

async function serveMcp(env: NodeJS.ProcessEnv): Promise<void> {
  const options = mcpClientOptionsFromEnv(env);
  const client = createClient(options);
  const agent =
    options.clientId !== undefined ||
    options.token?.startsWith("rso_") === true;
  await createMcpServer(client, { agent }).connect(new StdioServerTransport());
}

const resources = [
  "view",
  "project",
  "team",
  "initiative",
  "milestone",
  "commitment",
  "task",
  "comment",
  "status",
  "whoami",
  "notification",
  "event",
  "label",
  "user",
  "workspace",
  "template",
];

const isHelp = (arg: string | undefined) => arg === "--help" || arg === "-h";

async function main(argv: readonly string[]): Promise<void> {
  const [first, second] = argv;
  if (first === undefined) throw new UsageError(usage.trimEnd());
  if (
    (argv.length === 1 && isHelp(first)) ||
    (argv.length === 2 && first === "mcp" && isHelp(second))
  ) {
    process.stdout.write(usage);
    return;
  }
  if (resources.includes(first)) {
    if (!argv.some(isHelp)) return runCommand(argv, process.env);
    process.stdout.write(usage);
    return;
  }
  if (first === "mcp" && argv.length === 1) return serveMcp(process.env);
  if (first === "--version" && argv.length === 1) {
    process.stdout.write(`${version()}\n`);
    return;
  }
  const known = first === "mcp" || first === "--version" || isHelp(first);
  const bad = known ? (second ?? "") : first;
  const kind = bad.startsWith("-") ? "option" : known ? "argument" : "command";
  throw new UsageError(`Unknown ${kind}: ${bad || '""'}\n\n${usage.trimEnd()}`);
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
