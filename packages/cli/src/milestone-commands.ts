import {
  createMilestoneRoute,
  getMilestoneRoute,
  listMilestonesRoute,
  listMilestoneTasksRoute,
  updateMilestoneRoute,
} from "@resolay/schema";
import {
  argumentsOf,
  type Call,
  checked,
  inputAs,
  onlyId,
  pageOf,
  paging,
  savedOnce,
  text,
} from "./command-input.ts";
import {
  milestoneTaskCommands,
  milestoneTaskUsage,
} from "./milestone-task-commands.ts";

export const milestoneUsage = `
  Everyone who can open the project, now or later, sees a milestone's name and
  target date. The notes on the tasks of an initiative apply to those of a
  milestone too. Repeat a create or update with the same key and input.
  resolay milestone list --project ID [--limit N] [--cursor CURSOR]
  resolay milestone get ID
  resolay milestone create --project ID --idempotency-key KEY --if-match ETAG
                           < milestone.json
  resolay milestone update ID --idempotency-key KEY --if-match ETAG
                           < changes.json
  resolay milestone tasks ID [--bucket BUCKET] [--team TEAM_ID] [--limit N]
                          [--cursor CURSOR]
${milestoneTaskUsage}`;

function listMilestones(args: string[]): Call {
  const { values } = argumentsOf({
    args,
    options: { project: text, ...paging },
  });
  const { project: id, ...given } = values;
  const params = checked(listMilestonesRoute.request.params, { id });
  const query = checked(listMilestonesRoute.request.query, given);
  return (client) => client.request(listMilestonesRoute, { params, query });
}

function getMilestone(args: string[]): Call {
  const { positionals } = argumentsOf({ args, allowPositionals: true });
  const params = checked(getMilestoneRoute.request.params, onlyId(positionals));
  return (client) => client.request(getMilestoneRoute, { params });
}

async function createMilestone(args: string[]): Promise<Call> {
  const { values } = argumentsOf({
    args,
    options: { project: text, "idempotency-key": text, "if-match": text },
  });
  const { request } = createMilestoneRoute;
  const params = checked(request.params, { id: values.project });
  const headers = checked(request.headers, values);
  const body = await inputAs(request.body);
  return (client) =>
    savedOnce(client, createMilestoneRoute, { params, headers, body });
}

async function updateMilestone(args: string[]): Promise<Call> {
  const { values, positionals } = argumentsOf({
    args,
    options: { "idempotency-key": text, "if-match": text },
    allowPositionals: true,
  });
  const { request } = updateMilestoneRoute;
  const params = checked(request.params, onlyId(positionals));
  const headers = checked(request.headers, values);
  const body = await inputAs(request.body);
  return (client) =>
    savedOnce(client, updateMilestoneRoute, { params, headers, body });
}

function listTasks(args: string[]): Call {
  const { values, positionals } = argumentsOf({
    args,
    options: { bucket: text, team: text, ...paging },
    allowPositionals: true,
  });
  const { team: teamId, ...given } = values;
  const { request } = listMilestoneTasksRoute;
  const params = checked(request.params, onlyId(positionals));
  const query = checked(request.query, { ...given, teamId });
  return (client) => pageOf(client, listMilestoneTasksRoute, { params, query });
}

export const milestoneCommands = [
  ["milestone list", listMilestones],
  ["milestone get", getMilestone],
  ["milestone create", createMilestone],
  ["milestone update", updateMilestone],
  ["milestone tasks", listTasks],
  ...milestoneTaskCommands,
] as const;
