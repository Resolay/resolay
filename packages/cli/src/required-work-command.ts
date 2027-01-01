import {
  listInitiativeTasksRoute,
  requiredWorkPagesNotice,
  visibleWorkNotice,
} from "@resolay/schema";
import {
  argumentsOf,
  type Call,
  checked,
  onlyId,
  pageOf,
  paging,
  text,
} from "./command-input.ts";

export const requiredWorkUsage = `  resolay initiative tasks ID [--bucket BUCKET] [--team TEAM_ID]
                            [--project PROJECT_ID] [--limit N] [--cursor CURSOR]
  ${visibleWorkNotice}
  ${requiredWorkPagesNotice.replace(/(.{1,74})(?: |$)/g, "$1\n  ").trimEnd()}`;

function listTasks(args: string[]): Call {
  const { values, positionals } = argumentsOf({
    args,
    options: { bucket: text, team: text, project: text, ...paging },
    allowPositionals: true,
  });
  const { team: teamId, project: outcomeId, ...given } = values;
  const { request } = listInitiativeTasksRoute;
  const params = checked(request.params, onlyId(positionals));
  const query = checked(request.query, { ...given, teamId, outcomeId });
  return (client) =>
    pageOf(client, listInitiativeTasksRoute, { params, query });
}

export const requiredWorkCommands = [["initiative tasks", listTasks]] as const;
