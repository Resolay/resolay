import {
  CreateOutcome,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  editOutcomeUpdateRoute,
  listOutcomeUpdatesRoute,
  setOutcomeUpdateReactionRoute,
  TeamKey,
  UpdateOutcome,
  updateOutcomeRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { z } from "zod";
import { flag, reaction } from "./command-input.ts";
import { inTeam, routeCommand } from "./write-commands.ts";

export const projectUsage = `  resolay project create --name TEXT --lead-team KEY [FIELD]...
                         [--idempotency-key KEY]
  resolay project update ID --if-match VERSION [--name TEXT] [--lead-team KEY]
                         [FIELD]... [--clear-description]
    FIELD: [--description TEXT | --description-file FILE|-] [--state STATE]
           [--lead ID|none] [--start-on DATE|none] [--target-on DATE|none]
           [--team KEY]...
    --team replaces the participating teams, which include the lead team.
  resolay project updates ID [--limit N] [--cursor CURSOR]
  resolay project post ID --health HEALTH (--body TEXT | --body-file FILE|-)
                       [--idempotency-key KEY]
  resolay project edit-post ID UPDATE_ID --if-match VERSION [--health HEALTH]
                       [--body TEXT | --body-file FILE|-]
  resolay project react ID UPDATE_ID --emoji EMOJI [--no-active]`;

type ByKey = {
  leadTeamId?: TeamKey | undefined;
  teamIds?: TeamKey[] | undefined;
};
const byKey = {
  leadTeamId: TeamKey.optional(),
  teamIds: z.array(TeamKey).optional(),
};

const placed =
  <Body>(schema: z.ZodType<Body>) =>
  async (client: Client, { leadTeamId, teamIds, ...fields }: ByKey) => {
    const idOf = async (key: TeamKey) => (await inTeam(client, key)).projectId;
    return schema.parse({
      ...fields,
      ...(leadTeamId && { leadTeamId: await idOf(leadTeamId) }),
      ...(teamIds && { teamIds: await Promise.all(teamIds.map(idOf)) }),
    });
  };

export const projectCommands = [
  [
    "project create",
    routeCommand(createOutcomeRoute, {
      fields: CreateOutcome.extend({ ...byKey, leadTeamId: TeamKey }),
      place: placed(CreateOutcome),
    }),
  ],
  [
    "project update",
    routeCommand(updateOutcomeRoute, {
      fields: UpdateOutcome.extend(byKey),
      headers: updateOutcomeRoute.request.headers.required(),
      more: { "clear-description": flag },
      place: placed(UpdateOutcome),
    }),
  ],
  ["project updates", routeCommand(listOutcomeUpdatesRoute)],
  ["project post", routeCommand(createOutcomeUpdateRoute)],
  ["project edit-post", routeCommand(editOutcomeUpdateRoute)],
  [
    "project react",
    routeCommand(setOutcomeUpdateReactionRoute, { fields: reaction }),
  ],
] as const;
