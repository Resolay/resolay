import type { ParseArgsConfig } from "node:util";
import {
  getTaskRoute,
  listCommentsRoute,
  listTasksRoute,
  meRoute,
  withGraphTeamIds,
  withTeamId,
} from "@resolay/schema";
import { z } from "zod";
import {
  argumentsOf,
  type Call,
  checked,
  only,
  pageOf,
  paging,
  text,
} from "./command-input.ts";

export const taskUsage = `  resolay whoami
  resolay task list [--team KEY] [--project ID|none] [--view|--label|--status ID]
                    [--assignee|--delegate|--holder|--creator|--subscriber ID|me]
                    [--parent|--ancestor|--blocks|--blocked-by TASK] [--q TEXT]
                    [--status-type TYPE]... [--[no-]open] [--[no-]blocked]
                    [--[no-]waiting] [--archived] [--activity me] [--comments]
                    [--pull-request URL] [--pull-request-state STATE]
                    [--priority N] [--updated-after TIME] [--handoff-line]
                    [--row-context] [--holder-activity] [--sort SORT]
                    [--limit N] [--cursor CURSOR]
  resolay task get TASK [--include PART,...]
  resolay comment list TASK [--type TYPE] [--limit N] [--cursor CURSOR]`;

const { outcome, ...shape } = listTasksRoute.request.query.shape;
const filters = z.object({ ...shape, team: shape.project, project: outcome });

export const optionOf = (field: string) =>
  field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

const options: NonNullable<ParseArgsConfig["options"]> = Object.fromEntries(
  Object.entries(filters.shape).map(([field, filter]) => {
    const isFlag = filter.safeParse("true").data === true;
    const type = isFlag ? "boolean" : "string";
    const input = z.toJSONSchema(filter, { io: "input" });
    const accepted = [input, ...(input.anyOf ?? [])];
    const multiple = accepted.some(({ type }) => type === "array");
    return [optionOf(field), { type, multiple }];
  }),
);

export { options as taskListOptions };

function listTasks(args: string[]): Call {
  const { values } = argumentsOf({ args, options, allowNegative: true });
  const given = Object.fromEntries(
    Object.keys(filters.shape).map((field) => {
      const value = values[optionOf(field)];
      return [field, typeof value === "boolean" ? String(value) : value];
    }),
  );
  checked(filters, given);
  const { team, project, ...same } = given as z.input<typeof filters>;
  const query = { ...same, project: team, outcome: project };
  return async (client) => {
    const page = await pageOf(client, listTasksRoute, { query });
    return { ...page, data: page.data.map(withTeamId) };
  };
}

function ofTask(args: string[], options: Record<string, typeof text>) {
  const config = { args, options, allowPositionals: true };
  const { values, positionals } = argumentsOf(config);
  const ref = only("task", positionals);
  return { params: checked(getTaskRoute.request.params, { ref }), values };
}

function getTask(args: string[]): Call {
  const { params, values } = ofTask(args, { include: text });
  checked(getTaskRoute.request.query, values);
  return async (client) => {
    const task = await client.request(getTaskRoute, { params, query: values });
    const related = task.related?.map(withTeamId);
    const graph = task.graph && withGraphTeamIds(task.graph);
    return { ...withTeamId(task), related, graph };
  };
}

function listComments(args: string[]): Call {
  const { params, values } = ofTask(args, { type: text, ...paging });
  const query = checked(listCommentsRoute.request.query, values);
  return (client) => pageOf(client, listCommentsRoute, { params, query });
}

const whoami: Call = async (client) => {
  const caller = await client.request(meRoute);
  return { ...caller, teams: caller.projects };
};

export const taskCommands: [string, (args: string[]) => Call][] = [
  ["whoami", () => whoami],
  ["task list", listTasks],
  ["task get", getTask],
  ["comment list", listComments],
];
