import {
  createLabelRoute,
  getActorRoute,
  getWorkspaceRoute,
  LabelScopeInput,
  listActorsRoute,
  listLabelsRoute,
  listTemplatesRoute,
  updateLabelRoute,
  withTeamId,
} from "@resolay/schema";
import { inTeam, routeCommand } from "./write-commands.ts";

export const directoryUsage = `  resolay label list [--team KEY] [--limit N] [--cursor CURSOR]
  resolay label create --name TEXT --color COLOR [--team KEY] [--group ID]
                       [--replace-project-labels]
  resolay label update LABEL [--name TEXT] [--color COLOR] [--group ID|none]
                       [--replace-project-labels]
  resolay user list [--handle HANDLE] [--q TEXT] [--include-deactivated]
                    [--limit N] [--cursor CURSOR]
  resolay user get ID
  resolay workspace get
  resolay template list --team KEY`;

export const directoryCommands = [
  [
    "label list",
    routeCommand(listLabelsRoute, {
      fields: LabelScopeInput.omit({ project: true }),
      answer: (page) => ({ ...page, data: page.data.map(withTeamId) }),
    }),
  ],
  [
    "label create",
    routeCommand(createLabelRoute, {
      place: async (client, body: object, team) => ({
        ...body,
        ...(team && (await inTeam(client, team))),
      }),
      answer: withTeamId,
    }),
  ],
  ["label update", routeCommand(updateLabelRoute, { answer: withTeamId })],
  ["user list", routeCommand(listActorsRoute)],
  ["user get", routeCommand(getActorRoute)],
  ["workspace get", routeCommand(getWorkspaceRoute)],
  ["template list", routeCommand(listTemplatesRoute)],
] as const;
