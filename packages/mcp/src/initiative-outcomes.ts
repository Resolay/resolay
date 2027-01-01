import {
  getInitiativeOutcomeRoute,
  InitiativeId,
  listInitiativeOutcomesRoute,
  OutcomeId,
  SaveInitiativeOutcome,
  saveInitiativeOutcomeRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { z } from "zod";
import {
  type Answer,
  plannedWrite,
  type Register,
  writeInput,
} from "./planned-writes.ts";

export const initiativeOutcomeToolScopes = {
  list_initiative_outcomes: "read",
  get_initiative_outcome: "read",
  save_initiative_outcome: "tasks:write",
} as const;

const initiativeId = InitiativeId.describe(
  "An initiative ID from list_initiatives.",
);
const target = {
  initiativeId,
  outcomeId: OutcomeId.describe("A project ID from list_outcomes."),
};

export function registerInitiativeOutcomeTools(
  register: Register<keyof typeof initiativeOutcomeToolScopes>,
  answer: Answer,
  client: Client,
  signal: AbortSignal,
): void {
  register(
    "list_initiative_outcomes",
    {
      description:
        "List the projects linked to an initiative that you can open, its home project included, newest first.",
      inputSchema: z.strictObject({
        initiativeId,
        ...listInitiativeOutcomesRoute.request.query.shape,
      }),
    },
    ({ initiativeId: id, ...query }) => {
      const options = { params: { id }, query, signal };
      return answer(() => client.request(listInitiativeOutcomesRoute, options));
    },
  );

  register(
    "get_initiative_outcome",
    {
      description:
        "Get a project and whether it is linked to an initiative, also before it is linked. Pass the `etag` of the answer to save_initiative_outcome.",
      inputSchema: z.strictObject(target),
    },
    ({ initiativeId: id, outcomeId }) => {
      const options = { params: { id, outcomeId }, signal };
      return answer(() => client.request(getInitiativeOutcomeRoute, options));
    },
  );

  register(
    "save_initiative_outcome",
    {
      description:
        "Link a project to an initiative, so that save_initiative_task can add its tasks, or unlink it. Change only a link that you were asked to change. Linking gives nobody access to anything. Unlinking keeps the required tasks of the project, which then need review. The home project cannot be unlinked. After a lost answer or a 5xx other than planning-suspended, repeat the same call with the same idempotencyKey. A 404 on a repeat means that you can no longer open the project or initiative, although the change may be saved. After a 412, call get_initiative_outcome again before you decide.",
      inputSchema: z.strictObject({
        ...target,
        ...SaveInitiativeOutcome.shape,
        ...writeInput(
          "The etag from get_initiative_outcome, unchanged, with its quotes.",
        ),
      }),
    },
    ({ initiativeId: id, outcomeId, idempotencyKey, ifMatch, ...body }) => {
      const sent = { idempotencyKey, ifMatch };
      const { options, save } = plannedWrite(answer, sent, signal);
      const change = { ...options, params: { id, outcomeId }, body };
      return save(() => client.request(saveInitiativeOutcomeRoute, change));
    },
  );
}

export const initiativeOutcomesTemplate = (client: Client) => ({
  kind: "initiatives",
  suffix: "/outcomes",
  label: "Projects of an initiative",
  description:
    "The first 200 projects linked to an initiative that you can open, newest first.",
  id: InitiativeId,
  read: (id: string, signal: AbortSignal) =>
    client.request(listInitiativeOutcomesRoute, {
      params: { id },
      query: { limit: 200 },
      signal,
    }),
});
