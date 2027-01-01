import { type ParseArgsConfig, parseArgs } from "node:util";
import {
  getOutcomeRoute,
  getViewRoute,
  getWorkspaceViewRoute,
  listOutcomesRoute,
  listViewsRoute,
  listWorkspaceViewsRoute,
} from "@resolay/schema";
import {
  type Client,
  type ContractRoute,
  createClient,
  OAuthTokenError,
  ProblemError,
  type RequestOptions,
} from "@resolay/sdk";
import { z } from "zod";
import { mcpClientOptionsFromEnv } from "./mcp-client.ts";

export const readUsage = `  resolay view list [--workspace | --team KEY] [--limit N] [--cursor CURSOR]
  resolay view get ID [--workspace]
  resolay project list [--team KEY] [--state STATE]... [--archived]
                       [--time-zone ZONE] [--limit N] [--cursor CURSOR]
  resolay project get ID [--time-zone ZONE]`;

export class UsageError extends Error {}

type Read = (client: Client) => Promise<unknown>;

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const paging = { limit: text, cursor: text };

function argumentsOf<const Config extends ParseArgsConfig>(config: Config) {
  try {
    return parseArgs(config);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new UsageError(error.message);
  }
}

function checked<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new UsageError(z.prettifyError(parsed.error));
  return parsed.data;
}

function onlyId(positionals: string[]) {
  if (positionals.length !== 1) throw new UsageError("Pass one ID.");
  return { id: positionals[0] };
}

async function pageOf<R extends ContractRoute>(
  client: Client,
  route: R,
  options: RequestOptions<R>,
) {
  let unreadableCount = 0;
  const onUnreadable = () => unreadableCount++;
  const page = await client.request(route, { ...options, onUnreadable });
  return unreadableCount ? Object.assign({}, page, { unreadableCount }) : page;
}

function listViews(args: string[]): Read {
  const { values } = argumentsOf({
    args,
    options: { workspace: flag, team: text, ...paging },
  });
  const { workspace, ...given } = values;
  if (workspace) {
    const query = checked(listWorkspaceViewsRoute.request.query, given);
    return (client) => pageOf(client, listWorkspaceViewsRoute, { query });
  }
  const query = checked(listViewsRoute.request.query, given);
  return (client) => pageOf(client, listViewsRoute, { query });
}

function getView(args: string[]): Read {
  const { values, positionals } = argumentsOf({
    args,
    options: { workspace: flag },
    allowPositionals: true,
  });
  const route = values.workspace ? getWorkspaceViewRoute : getViewRoute;
  const params = checked(route.request.params, onlyId(positionals));
  return (client) => client.request(route, { params });
}

function listProjects(args: string[]): Read {
  const { values } = argumentsOf({
    args,
    options: {
      team: text,
      state: { ...text, multiple: true },
      archived: flag,
      "time-zone": text,
      ...paging,
    },
  });
  const { archived = false, "time-zone": timeZone, ...given } = values;
  const query = checked(listOutcomesRoute.request.query, {
    ...given,
    timeZone,
  });
  return (client) =>
    pageOf(client, listOutcomesRoute, {
      query: { ...query, archived: archived ? "true" : "false" },
    });
}

function getProject(args: string[]): Read {
  const { values, positionals } = argumentsOf({
    args,
    options: { "time-zone": text },
    allowPositionals: true,
  });
  const params = checked(getOutcomeRoute.request.params, onlyId(positionals));
  const query = checked(getOutcomeRoute.request.query, {
    timeZone: values["time-zone"],
  });
  return (client) => client.request(getOutcomeRoute, { params, query });
}

const reads = new Map([
  ["view list", listViews],
  ["view get", getView],
  ["project list", listProjects],
  ["project get", getProject],
]);

function jsonLine(value: unknown): string {
  const json = JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `${json}\n`;
}

function failureOf(error: unknown): object {
  if (error instanceof ProblemError) {
    const { problem, retryAfterSeconds } = error;
    return retryAfterSeconds === null
      ? problem
      : { ...problem, retryAfterSeconds };
  }
  if (error instanceof OAuthTokenError)
    return { title: error.message, status: error.status };
  return { title: "The server gave no readable answer." };
}

export async function runRead(
  [resource, action, ...args]: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const command = [resource, action].join(" ").trim();
  const parse = reads.get(command);
  if (!parse) {
    throw new UsageError(`Unknown command: ${command}\n\nUsage:\n${readUsage}`);
  }
  const read = parse(args);
  const client = createClient(mcpClientOptionsFromEnv(env));
  try {
    process.stdout.write(jsonLine(await read(client)));
  } catch (error) {
    process.stderr.write(jsonLine(failureOf(error)));
    process.exitCode = 1;
  }
}
