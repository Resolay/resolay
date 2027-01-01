import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  CreateInitiative,
  createInitiativeRoute,
  getInitiativeRoute,
  InitiativeId,
  listInitiativesRoute,
  OutcomeId,
  UpdateInitiative,
  updateInitiativeRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { z } from "zod";
import {
  type Answer,
  plannedWrite,
  type Register,
  writeInput,
} from "./planned-writes.ts";

export const initiativeToolScopes = {
  list_initiatives: "read",
  get_initiative: "read",
  save_initiative: "tasks:write",
} as const;

const outcomeId = OutcomeId.describe("A project ID from list_outcomes.");
const NewInitiative = CreateInitiative.extend({
  outcomeId,
  ownerId: CreateInitiative.shape.ownerId.describe(
    "A person or agent ID from list_users.",
  ),
  taskIds: CreateInitiative.shape.taskIds.describe(
    "Task UUIDs from full list_tasks rows (compact: false), all in the home project or one of linkedOutcomeIds.",
  ),
  linkedOutcomeIds: CreateInitiative.shape.linkedOutcomeIds.describe(
    "Project IDs from list_outcomes, to link besides the home project.",
  ),
});

export function registerInitiativeTools(
  register: Register<keyof typeof initiativeToolScopes>,
  answer: Answer,
  invalid: (error: z.ZodError) => CallToolResult,
  client: Client,
  signal: AbortSignal,
): void {
  register(
    "list_initiatives",
    {
      description: `List the initiatives of a home project, newest first. Pass \`withdrawn: true\` for the withdrawn ones, which are left out otherwise. Pass the \`etag\` of the answer to save_initiative.`,
      inputSchema: z.strictObject({
        outcomeId,
        ...listInitiativesRoute.request.query.shape,
        withdrawn: z.boolean().default(false),
      }),
    },
    ({ outcomeId: id, withdrawn, ...page }) =>
      answer(() =>
        client.request(listInitiativesRoute, {
          params: { id },
          query: { ...page, withdrawn: withdrawn ? "true" : "false" },
          signal,
        }),
      ),
  );

  register(
    "get_initiative",
    {
      description: "Get an initiative by its ID.",
      inputSchema: z.strictObject({ id: InitiativeId }),
    },
    ({ id }) =>
      answer(() =>
        client.request(getInitiativeRoute, { params: { id }, signal }),
      ),
  );

  register(
    "save_initiative",
    {
      description: `Create an initiative in its home project, or edit one by passing its \`id\`. To create, pass outcomeId and every other field. To edit, pass only the fields to change, without outcomeId, taskIds and linkedOutcomeIds. To withdraw one that is not wanted, or to reinstate it, pass only \`withdrawn\`; a withdrawn one accepts no other change. Everyone who can open the project, now or later, sees the name, goal, owner and target date, so leave out facts from private teams. Name only tasks that you were asked to include. After a lost answer or a 5xx other than planning-suspended, repeat the same call with the same idempotencyKey. A 404 on a repeat means that you can no longer open it, although it may be saved. After a 412 to a creation, call list_initiatives again, also with \`withdrawn: true\`, and after a 412 to an edit, get_initiative, before you decide.`,
      inputSchema: z.strictObject({
        id: InitiativeId.optional().describe(
          "Required to edit. Omit to create.",
        ),
        ...NewInitiative.partial().shape,
        withdrawn: UpdateInitiative.shape.withdrawn,
        ...writeInput(
          "The etag unchanged, with its quotes: of the whole list_initiatives answer to create, of the initiative to edit.",
        ),
      }),
    },
    ({ id, idempotencyKey, ifMatch, ...input }) => {
      const sent = { idempotencyKey, ifMatch };
      const { options, save } = plannedWrite(answer, sent, signal);
      if (id) {
        const patch = UpdateInitiative.safeParse(input);
        if (!patch.success) return invalid(patch.error);
        const edit = { ...options, params: { id }, body: patch.data };
        return save(() => client.request(updateInitiativeRoute, edit));
      }
      const created = NewInitiative.safeParse(input);
      if (!created.success) return invalid(created.error);
      const { outcomeId: home, ...body } = created.data;
      const creation = { ...options, params: { id: home }, body };
      return save(() => client.request(createInitiativeRoute, creation));
    },
  );
}

export const initiativeTemplates = (client: Client) => [
  {
    kind: "outcomes",
    suffix: "/initiatives",
    label: "Initiatives of a Project",
    description:
      "The first 200 initiatives of a home project, newest first. Withdrawn ones are left out.",
    id: OutcomeId,
    read: (id: string, signal: AbortSignal) =>
      client.request(listInitiativesRoute, {
        params: { id },
        query: { limit: 200 },
        signal,
      }),
  },
  {
    kind: "initiatives",
    label: "Initiative",
    description: "The name, goal, owner and target date of an initiative.",
    id: InitiativeId,
    read: (id: string, signal: AbortSignal) =>
      client.request(getInitiativeRoute, { params: { id }, signal }),
  },
];
