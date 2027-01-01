import type { ParseArgsConfig } from "node:util";
import {
  CreateComment,
  CreateTask,
  createCommentRoute,
  createTaskRoute,
  getTeamRoute,
  listStatusesRoute,
  type TaskWriteResult,
  TeamKey,
  UpdateTask,
  updateTaskRoute,
  withTeamId,
} from "@resolay/schema";
import type {
  Client,
  ContractRoute,
  RequestOptions,
  ResponseBody,
} from "@resolay/sdk";
import { z } from "zod";
import {
  argumentsOf,
  type Call,
  checked,
  flag,
  only,
  optionOf,
  pageOf,
  printableKey,
  queryIn,
  text,
  textIn,
  UsageError,
} from "./command-input.ts";

export const writeUsage = `  resolay status list --team KEY
  resolay task create --team KEY --title TEXT [FIELD]... [--idempotency-key KEY]
  resolay task update TASK [--if-match VERSION] [--team KEY] [--title TEXT]
                      [FIELD]... [--clear-description]
                      [--duplicate-of TASK|none]
                      [--remove-blocks|--remove-blocked-by TASK]...
                      [--related|--remove-related TASK]...
                      [--remove-pull-request URL]... [--idempotency-key KEY]
    FIELD: [--description TEXT | --description-file FILE|-] [--status ID]
           [--priority N] [--assignee|--delegate ID|none] [--due-on DATE|none]
           [--handoff-note TEXT | --handoff-note-file FILE|-]
           [--parent TASK|none] [--project ID|none] [--label ID]...
           [--label none] [--blocks|--blocked-by TASK]...
           [--pull-request "URL [TITLE]"]...
    --label replaces all labels of the task.
    --team in task update moves the task to that team.
  resolay comment create TASK (--body TEXT | --body-file FILE|-) [--type TYPE]
                         [--parent COMMENT] [--idempotency-key KEY]`;

type Command = (args: string[]) => Call | Promise<Call>;
type Fields = { shape: Record<string, z.ZodType> };
type Options = NonNullable<ParseArgsConfig["options"]>;

const renamed: Record<string, string> = {
  projectId: "team",
  teamIds: "team",
  outcomeId: "project",
  labelIds: "label",
  pullRequests: "pull-request",
  removePullRequests: "remove-pull-request",
};
const longTexts = ["description", "handoffNote", "body"];

const nameOf = (field: string) =>
  renamed[field] ?? optionOf(field.replace(/Id$/, ""));

export function optionsOf(
  { shape }: Fields,
  headers = ["idempotency-key"],
): Options {
  const options: Options = {};
  for (const name of headers) options[name] = { type: "string" };
  for (const [field, schema] of Object.entries(shape)) {
    const multiple = schema.safeParse([]).success;
    const type = schema.safeParse(true).success ? "boolean" : "string";
    options[nameOf(field)] = { type, multiple };
    if (longTexts.includes(field))
      options[`${nameOf(field)}-file`] = { type: "string" };
  }
  return options;
}

function parsed(field: string, schema: z.ZodType, given: unknown) {
  if (given === "none" && schema.safeParse(null).success) return null;
  if (field === "labelIds" && String(given) === "none") return [];
  if (field === "priority" && /^\d$/.test(String(given))) return Number(given);
  if (field !== "pullRequests" || !Array.isArray(given)) return given;
  return given.map((link: string) => {
    const [url, ...title] = link.split(" ");
    return { url, title: title.join(" ") || undefined };
  });
}

export const empty = z.object({});

export async function inputOf<Body, Sent extends z.ZodObject>(
  schema: z.ZodType<Body> & Fields,
  accepted: Sent,
  args: string[],
  more: Options = {},
) {
  const named = optionsOf(schema, Object.keys(accepted.shape));
  const options = { ...named, ...more };
  const config = { args, options, allowPositionals: true, allowNegative: true };
  const { values, positionals } = argumentsOf(config);
  checked(printableKey.optional(), values["idempotency-key"]);
  const version = values["if-match"];
  const headers = checked(accepted, {
    ...values,
    "if-match": version && `"${version}"`,
  });
  const team =
    "projectId" in schema.shape
      ? checked(z.object({ team: TeamKey.optional() }), values).team
      : undefined;
  const body: Record<string, unknown> = {};
  for (const [field, fieldSchema] of Object.entries(schema.shape)) {
    if (field === "projectId") continue;
    const name = nameOf(field);
    const path = values[`${name}-file`];
    const ways = [name, `${name}-file`, `clear-${name}`];
    const given = ways.filter((way) => values[way] !== undefined);
    if (given.length > 1)
      throw new UsageError(`Pass either --${given.join(" or --")}.`);
    if (field === "description" && /^\s*$/.test(String(values[name])))
      throw new UsageError("There is no text in --description.");
    let value = parsed(field, fieldSchema, values[name]);
    if (typeof path === "string") value = await textIn(path);
    if (values[`clear-${name}`]) value = "";
    checked(z.object({ [name]: fieldSchema }), { [name]: value });
    if (value !== undefined) body[field] = value;
  }
  return { headers, positionals, team, body: checked(schema, body) };
}

async function onTask<Body, Sent extends z.ZodObject>(
  ...input: Parameters<typeof inputOf<Body, Sent>>
) {
  const { positionals, ...write } = await inputOf(...input);
  const ref = only("task", positionals);
  return { params: checked(updateTaskRoute.request.params, { ref }), ...write };
}

const written = ({ task, change }: TaskWriteResult) => ({
  task: withTeamId(task),
  change,
});

export async function inTeam(client: Client, key: TeamKey) {
  const { id } = await client.request(getTeamRoute, { params: { key } });
  return { projectId: id };
}

async function createTask(args: string[]): Promise<Call> {
  const schema = CreateTask.partial({ projectId: true });
  const accepted = createTaskRoute.request.headers;
  const { positionals, team, headers, body } = await inputOf(
    schema,
    accepted,
    args,
  );
  if (positionals.length) throw new UsageError("Pass the title as --title.");
  if (!team) throw new UsageError("Pass --team KEY.");
  return async (client) => {
    const placed = { ...body, ...(await inTeam(client, team)) };
    const write = { headers, body: placed };
    return written(await client.request(createTaskRoute, write));
  };
}

async function updateTask(args: string[]): Promise<Call> {
  const { team, body, ...write } = await onTask(
    UpdateTask,
    updateTaskRoute.request.headers,
    args,
    { "clear-description": flag },
  );
  return async (client) => {
    const moved = team && (await inTeam(client, team));
    const change = { ...write, body: { ...body, ...moved } };
    return written(await client.request(updateTaskRoute, change));
  };
}

async function createComment(args: string[]): Promise<Call> {
  const accepted = createCommentRoute.request.headers;
  const { team, ...write } = await onTask(CreateComment, accepted, args);
  return (client) => client.request(createCommentRoute, write);
}

type RouteRequest = {
  params?: z.ZodObject;
  query?: z.ZodObject;
  headers?: z.ZodObject;
  body?: { content: { "application/json": { schema: z.ZodType & Fields } } };
};

export function routeCommand<R extends ContractRoute, Input>(
  route: R,
  {
    fields,
    headers,
    more,
    place,
    answer = (value) => value,
  }: {
    fields?: z.ZodType<Input> & Fields;
    headers?: z.ZodObject;
    more?: Options;
    place?: (client: Client, input: Input, team?: TeamKey) => Promise<unknown>;
    answer?: (value: Awaited<ResponseBody<R>>) => unknown;
  } = {},
) {
  const request = ("request" in route ? route.request : {}) as RouteRequest;
  const sent = request.body?.content["application/json"].schema;
  const body = sent && ((fields ?? sent) as z.ZodType<Input> & Fields);
  const names = Object.keys(request.params?.shape ?? {});
  return async (args: string[]): Promise<Call> => {
    const given = {
      query: undefined,
      headers: {},
      body: undefined,
      team: undefined,
      ...(body
        ? await inputOf(
            body,
            headers ?? request.headers ?? empty,
            args,
            more,
          )
        : queryIn(
            (fields ?? request.query ?? empty) as z.ZodObject,
            args,
            true,
          )),
    };
    const { positionals, query, team } = given;
    if (positionals.length !== names.length)
      throw new UsageError(`This takes ${names.length} ID argument(s).`);
    const pairs = names.map((name, at) => [name, positionals[at]]);
    const params = checked(
      request.params ?? empty,
      Object.fromEntries(pairs),
    );
    return async (client) => {
      const input = place
        ? await place(client, given.body as Input, team)
        : given.body;
      const options = { params, query, headers: given.headers, body: input };
      return answer(
        await pageOf(client, route, options as unknown as RequestOptions<R>),
      );
    };
  };
}

function listStatuses(args: string[]): Call {
  const { values } = argumentsOf({ args, options: { team: text } });
  const team = listStatusesRoute.request.params.shape.key;
  const { team: key } = checked(z.object({ team }), values);
  return async (client) => {
    const page = await pageOf(client, listStatusesRoute, { params: { key } });
    return { ...page, data: page.data.map(withTeamId) };
  };
}

export const writeCommands: [string, Command][] = [
  ["status list", listStatuses],
  ["task create", createTask],
  ["task update", updateTask],
  ["comment create", createComment],
];
