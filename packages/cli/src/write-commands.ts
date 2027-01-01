import { readFileSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import type { ParseArgsConfig } from "node:util";
import {
  CreateComment,
  CreateTask,
  createCommentRoute,
  createTaskRoute,
  IfMatch,
  listStatusesRoute,
  type TaskWriteResult,
  UpdateTask,
  updateTaskRoute,
  withTeamId,
} from "@resolay/schema";
import { z } from "zod";
import {
  argumentsOf,
  type Call,
  checked,
  only,
  pageOf,
  printableKey,
  text,
  UsageError,
} from "./commands.ts";
import { optionOf } from "./task-commands.ts";

export const writeUsage = `  resolay status list --team KEY
  resolay task create --team ID --title TEXT [FIELD]... [--idempotency-key KEY]
  resolay task update TASK [--if-match VERSION] [--team ID] [--title TEXT]
                      [FIELD]... [--duplicate-of TASK|none]
                      [--remove-blocks|--remove-blocked-by TASK]...
                      [--related|--remove-related TASK]...
                      [--remove-pull-request URL]... [--idempotency-key KEY]
    FIELD: [--description TEXT | --description-file FILE|-] [--status ID]
           [--priority N] [--assignee|--delegate ID|none] [--due-on DATE|none]
           [--handoff-note TEXT | --handoff-note-file FILE|-]
           [--parent TASK|none] [--project ID|none] [--label ID]...
           [--label none] [--blocks|--blocked-by TASK]...
           [--pull-request "URL [TITLE]"]...
  resolay comment create TASK (--body TEXT | --body-file FILE|-) [--type TYPE]
                         [--parent COMMENT] [--idempotency-key KEY]`;

type Command = (args: string[]) => Call | Promise<Call>;
type Fields = { shape: Record<string, z.ZodType> };
type Options = NonNullable<ParseArgsConfig["options"]>;

const renamed: Record<string, string> = {
  projectId: "team",
  outcomeId: "project",
  labelIds: "label",
  pullRequests: "pull-request",
  removePullRequests: "remove-pull-request",
};
const longTexts = ["description", "handoffNote", "body"];

const nameOf = (field: string) =>
  renamed[field] ?? optionOf(field.replace(/Id$/, ""));

export function optionsOf({ shape }: Fields): Options {
  const options: Options = { "idempotency-key": { type: "string" } };
  for (const [field, schema] of Object.entries(shape)) {
    const multiple = schema.safeParse([]).success;
    options[nameOf(field)] = { type: "string", multiple };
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

async function textIn(path: string) {
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    const bytes = path === "-" ? buffer(process.stdin) : readFileSync(path);
    const content = utf8.decode(await bytes);
    if (content) return content;
  } catch {}
  throw new UsageError(`There is no UTF-8 text to read in ${path}.`);
}

async function inputOf<Body>(
  schema: z.ZodType<Body> & Fields,
  args: string[],
  more: Options = {},
) {
  const options: Options = { ...optionsOf(schema), ...more };
  const config = { args, options, allowPositionals: true };
  const { values, positionals } = argumentsOf(config);
  const version = values["if-match"];
  const key = printableKey.optional();
  const headers = checked(
    z.object({ "idempotency-key": key, "if-match": IfMatch.optional() }),
    { ...values, "if-match": version && `"${version}"` },
  );
  const body: Record<string, unknown> = {};
  for (const [field, accepted] of Object.entries(schema.shape)) {
    const name = nameOf(field);
    const path = values[`${name}-file`];
    if (path !== undefined && values[name] !== undefined)
      throw new UsageError(`Pass either --${name} or --${name}-file.`);
    let value = parsed(field, accepted, values[name]);
    if (typeof path === "string") value = await textIn(path);
    checked(z.object({ [name]: accepted }), { [name]: value });
    body[field] = value;
  }
  return { headers, positionals, body: checked(schema, body) };
}

async function onTask<Body>(...input: Parameters<typeof inputOf<Body>>) {
  const { positionals, ...write } = await inputOf(...input);
  const ref = only("task", positionals);
  return { params: checked(updateTaskRoute.request.params, { ref }), ...write };
}

const written = ({ task, change }: TaskWriteResult) => ({
  task: withTeamId(task),
  change,
});

async function createTask(args: string[]): Promise<Call> {
  const { positionals, ...write } = await inputOf(CreateTask, args);
  if (positionals.length) throw new UsageError("Pass the title as --title.");
  return async (client) =>
    written(await client.request(createTaskRoute, write));
}

async function updateTask(args: string[]): Promise<Call> {
  const write = await onTask(UpdateTask, args, { "if-match": text });
  return async (client) =>
    written(await client.request(updateTaskRoute, write));
}

async function createComment(args: string[]): Promise<Call> {
  const write = await onTask(CreateComment, args);
  return (client) => client.request(createCommentRoute, write);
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
