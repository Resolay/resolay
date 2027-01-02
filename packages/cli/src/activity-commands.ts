import {
  eventsForMe,
  reportRefusal,
  TaskReportInput,
  taskReport,
} from "@resolay/mcp";
import {
  listEventsRoute,
  listNotificationsRoute,
  meRoute,
  type Notification,
  ReorderTask,
  reorderTaskRoute,
  updateNotificationRoute,
  withTeamId,
} from "@resolay/schema";
import { z } from "zod";
import {
  argumentsOf,
  type Call,
  checked,
  only,
  text,
  UsageError,
} from "./command-input.ts";
import { empty, inputOf, routeCommand } from "./write-commands.ts";

export const activityUsage = `  resolay notification list [--unread-only] [--include-snoozed]
                            [--holder-mention-only] [--limit N] [--cursor CURSOR]
  resolay notification mark ID [--[no-]read] [--snoozed-until-at TIME|none]
  resolay event list [--after SEQ] [--since TIME] [--limit N]
  resolay task report --since TIME [--no-joined] [--view ID] [--include-quiet]
                      [--outcome all|completed|canceled|closed|open] [--by ID]
  resolay task reorder TASK_ID --team KEY (--before TASK_ID|none |
                       --after TASK_ID)`;

const withTaskTeam = (notice: Notification) => ({
  ...notice,
  task: withTeamId(notice.task),
});

function listEvents(args: string[]): Call {
  const options = { after: text, since: text, limit: text };
  const { values } = argumentsOf({ args, options });
  const { after, since, limit = "50" } = values;
  if (after?.trim() === "") throw new UsageError("Pass a position in --after.");
  if (after !== undefined && since !== undefined)
    throw new UsageError("Pass either after or since, not both.");
  const given = { after, since, limit };
  const query = checked(listEventsRoute.request.query, given);
  const input = {
    after: after === undefined ? undefined : query.after,
    since: query.since,
    limit: query.limit,
  };
  return (client) =>
    eventsForMe(client, input, async () => (await client.request(meRoute)).id);
}

async function reportTasks(args: string[]): Promise<Call> {
  const { positionals, body } = await inputOf(TaskReportInput, empty, args);
  if (positionals.length) throw new UsageError("Pass only options.");
  const refusal = reportRefusal(body);
  if (refusal) throw new UsageError(refusal);
  return (client) => taskReport(client, body);
}

function reorder(args: string[]): Call {
  const options = { team: text, before: text, after: text };
  const config = { args, options, allowPositionals: true };
  const { values, positionals } = argumentsOf(config);
  const { team, before, after } = values;
  const { key } = reorderTaskRoute.request.params.shape;
  const params = checked(z.object({ team: key }), { team });
  const move = checked(ReorderTask, {
    taskId: only("task ID", positionals),
    ...(before !== undefined && { before: before === "none" ? null : before }),
    ...(after !== undefined && { after }),
  });
  return (client) =>
    client.request(reorderTaskRoute, {
      params: { key: params.team },
      body: move,
    });
}

export const activityCommands = [
  [
    "notification list",
    routeCommand(listNotificationsRoute, {
      answer: (page) => ({ ...page, data: page.data.map(withTaskTeam) }),
    }),
  ],
  [
    "notification mark",
    routeCommand(updateNotificationRoute, { answer: withTaskTeam }),
  ],
  ["event list", listEvents],
  ["task report", reportTasks],
  ["task reorder", reorder],
] as const;
