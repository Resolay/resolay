import { buffer } from "node:stream/consumers";
import { type ParseArgsConfig, parseArgs } from "node:util";
import {
  createViewRoute,
  createWorkspaceViewRoute,
  getOutcomeRoute,
  getTeamRoute,
  getViewRoute,
  getWorkspaceViewRoute,
  IdempotencyKey,
  listOutcomesRoute,
  listTeamsRoute,
  listViewsRoute,
  listWorkspaceViewsRoute,
  updateViewRoute,
  updateWorkspaceViewRoute,
} from "@resolay/schema";
import {
  type Client,
  type ClientOptions,
  type ContractRoute,
  createClient,
  isProblem,
  OAuthTokenError,
  ProblemError,
  type RequestOptions,
} from "@resolay/sdk";
import { z } from "zod";
import { mcpClientOptionsFromEnv } from "./mcp-client.ts";
import { taskCommands, taskUsage } from "./task-commands.ts";
import { writeCommands, writeUsage } from "./write-commands.ts";

export type { Call };
export { argumentsOf, checked, flag, only, pageOf, paging, printableKey, text };

export const commandUsage = `  resolay view list [--workspace | --team KEY] [--limit N] [--cursor CURSOR]
  resolay view get ID [--workspace]
  resolay view create [--workspace] --idempotency-key KEY < view.json
  resolay view update ID [--workspace] --if-match VERSION < changes.json
  resolay project list [--team KEY] [--state STATE]... [--archived]
                       [--time-zone ZONE] [--limit N] [--cursor CURSOR]
  resolay project get ID [--time-zone ZONE]
  resolay team list [--limit N] [--cursor CURSOR]
  resolay team get KEY
${taskUsage}
${writeUsage}`;

export class UsageError extends Error {}

type Call = (client: Client) => Promise<unknown>;

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const paging = { limit: text, cursor: text };

function argumentsOf<const Config extends ParseArgsConfig>(config: Config) {
  try {
    const given = new Set<string>();
    const { tokens = [] } = parseArgs({ ...config, tokens: true });
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      const { name } = token;
      if (given.has(name) && !config.options?.[name]?.multiple)
        throw new UsageError(`Pass --${name} once.`);
      given.add(name);
    }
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

function only(name: string, positionals: string[]) {
  if (positionals.length !== 1) throw new UsageError(`Pass one ${name}.`);
  return positionals[0];
}

const onlyId = (positionals: string[]) => ({ id: only("ID", positionals) });

async function inputAs<Schema extends z.ZodType>(schema: {
  content: { "application/json": { schema: Schema } };
}) {
  let input: unknown;
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    input = JSON.parse(utf8.decode(await buffer(process.stdin)));
  } catch {
    throw new UsageError("Pass one JSON value on standard input.");
  }
  return checked(schema.content["application/json"].schema, input);
}

const printableKey = IdempotencyKey.refine(
  (key) => !/[^\x20-\x7e]/.test(key),
  "Use printable ASCII characters in the idempotency key.",
);
const createHeaders = z.object({ "idempotency-key": printableKey });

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

function listViews(args: string[]): Call {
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

function getView(args: string[]): Call {
  const { values, positionals } = argumentsOf({
    args,
    options: { workspace: flag },
    allowPositionals: true,
  });
  const route = values.workspace ? getWorkspaceViewRoute : getViewRoute;
  const params = checked(route.request.params, onlyId(positionals));
  return (client) => client.request(route, { params });
}

async function createView(args: string[]): Promise<Call> {
  const { values } = argumentsOf({
    args,
    options: { workspace: flag, "idempotency-key": text },
  });
  const headers = checked(createHeaders, values);
  if (values.workspace) {
    const body = await inputAs(createWorkspaceViewRoute.request.body);
    return (client) =>
      client.request(createWorkspaceViewRoute, { headers, body });
  }
  const body = await inputAs(createViewRoute.request.body);
  return (client) => client.request(createViewRoute, { headers, body });
}

async function updateView(args: string[]): Promise<Call> {
  const { values, positionals } = argumentsOf({
    args,
    options: { workspace: flag, "if-match": text },
    allowPositionals: true,
  });
  const { params, headers } = updateWorkspaceViewRoute.request;
  const version = values["if-match"];
  const target = {
    params: checked(params, onlyId(positionals)),
    headers: checked(headers, { "if-match": version && `"${version}"` }),
  };
  if (values.workspace) {
    const body = await inputAs(updateWorkspaceViewRoute.request.body);
    return (client) =>
      client.request(updateWorkspaceViewRoute, { ...target, body });
  }
  const body = await inputAs(updateViewRoute.request.body);
  return (client) => client.request(updateViewRoute, { ...target, body });
}

function listProjects(args: string[]): Call {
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

function getProject(args: string[]): Call {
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

function listTeams(args: string[]): Call {
  const { values } = argumentsOf({ args, options: paging });
  const query = checked(listTeamsRoute.request.query, values);
  return (client) => pageOf(client, listTeamsRoute, { query });
}

function getTeam(args: string[]): Call {
  const { positionals } = argumentsOf({ args, allowPositionals: true });
  const key = only("team key", positionals);
  const params = checked(getTeamRoute.request.params, { key });
  return (client) => client.request(getTeamRoute, { params });
}

const commands = new Map<string, (args: string[]) => Call | Promise<Call>>([
  ["view list", listViews],
  ["view get", getView],
  ["view create", createView],
  ["view update", updateView],
  ["project list", listProjects],
  ["project get", getProject],
  ["team list", listTeams],
  ["team get", getTeam],
  ...taskCommands,
  ...writeCommands,
]);

export const commandNames = [...commands.keys()];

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

function mayHaveSaved(error: unknown): boolean {
  if (error instanceof ProblemError)
    return (
      error.status >= 500 ||
      error.status === 408 ||
      isProblem(error, "idempotency-key-in-use")
    );
  return !(error instanceof OAuthTokenError);
}

function refuseMalformed({ baseUrl = "", token = "" }: ClientOptions): void {
  const url = URL.parse(baseUrl);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password)
    throw new UsageError(
      "Set RESOLAY_URL to an http or https URL without a user name or password.",
    );
  try {
    new Headers({ authorization: `Bearer ${token}` });
  } catch {
    throw new UsageError("Set RESOLAY_TOKEN to the token alone, on one line.");
  }
}

export async function runCommand(
  [resource, action, ...args]: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const name = [resource, action].join(" ").trim();
  const parse = commands.get(name);
  if (!parse) {
    throw new UsageError(`Unknown command: ${name}\n\nUsage:\n${commandUsage}`);
  }
  const call = await parse(args);
  const options = mcpClientOptionsFromEnv(env);
  refuseMalformed(options);
  const client = createClient(options);
  let writing = false;
  const request: Client["request"] = (route, ...rest) => {
    writing = route.method !== "get";
    return client.request(route, ...rest);
  };
  try {
    process.stdout.write(jsonLine(await call({ ...client, request })));
  } catch (error) {
    const failure = failureOf(error);
    const unknown = writing && mayHaveSaved(error);
    process.stderr.write(
      jsonLine(unknown ? { ...failure, result: "unknown" } : failure),
    );
    process.exitCode = 1;
  }
}
