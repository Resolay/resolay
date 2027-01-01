import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  CreateInitiative,
  createInitiativeRoute,
  getInitiativeRoute,
  type Initiative,
  InitiativeId,
  listInitiativesRoute,
  OutcomeId,
  planningNotice,
  replayNotice,
  UpdateInitiative,
  updateInitiativeRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { z } from "zod";

export const initiativeToolScopes = {
  list_initiatives: "read",
  get_initiative: "read",
  save_initiative: "tasks:write",
} as const;

type Register = <Input extends z.ZodObject>(
  name: keyof typeof initiativeToolScopes,
  definition: { description: string; inputSchema: Input },
  callback: ToolCallback<Input>,
) => void;
type Answer = (
  call: () => Promise<Record<string, unknown>>,
) => Promise<CallToolResult>;

const { headers } = createInitiativeRoute.request;
const outcomeId = OutcomeId.describe("A project ID from list_outcomes.");
const NewInitiative = CreateInitiative.extend({
  outcomeId,
  ownerId: CreateInitiative.shape.ownerId.describe(
    "A person or agent ID from list_users.",
  ),
  taskIds: CreateInitiative.shape.taskIds.describe(
    "Task UUIDs from full list_tasks rows (compact: false), all in the home project.",
  ),
});

export function registerInitiativeTools(
  register: Register,
  answer: Answer,
  invalid: (error: z.ZodError) => CallToolResult,
  client: Client,
  signal: AbortSignal,
): void {
  register(
    "list_initiatives",
    {
      description: `${planningNotice} List the initiatives of a home project, newest first. Pass \`withdrawn: true\` for the withdrawn ones, which are left out otherwise. Pass the \`etag\` of the answer to save_initiative.`,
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
      description: `${planningNotice} Get an initiative by its ID.`,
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
      description: `${planningNotice} Create an initiative in its home project, or edit one by passing its \`id\`. To create, pass outcomeId and every other field. To edit, pass only the fields to change, without outcomeId and taskIds. To withdraw one that is not wanted, or to reinstate it, pass only \`withdrawn\`; a withdrawn one accepts no other change. Everyone who can open the project, now or later, sees the name, goal, owner and target date, so leave out facts from private teams. Name only tasks that you were asked to include. After a lost answer or a 5xx other than planning-suspended, repeat the same call with the same idempotencyKey. A 404 on a repeat means that you can no longer open it, although it may be saved. After a 412, call list_initiatives again, or get_initiative for an edit, before you decide.`,
      inputSchema: z.strictObject({
        id: InitiativeId.optional().describe(
          "Required to edit. Omit to create.",
        ),
        ...NewInitiative.partial().shape,
        withdrawn: UpdateInitiative.shape.withdrawn,
        idempotencyKey: headers.shape["idempotency-key"].describe(
          "A new key for each new decision. Keep it to repeat the same call.",
        ),
        ifMatch: headers.shape["if-match"].describe(
          "The etag unchanged, with its quotes: of the whole list_initiatives answer to create, of the initiative to edit.",
        ),
      }),
    },
    ({ id, idempotencyKey, ifMatch, ...input }) => {
      const replayed = {};
      const options = {
        headers: { "idempotency-key": idempotencyKey, "if-match": ifMatch },
        signal,
        onReplayed: () => Object.assign(replayed, { notice: replayNotice }),
      };
      const save = (saved: () => Promise<Initiative>) =>
        answer(async () => ({ ...(await saved()), ...replayed }));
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
    description: planningNotice,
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
    description: planningNotice,
    id: InitiativeId,
    read: (id: string, signal: AbortSignal) =>
      client.request(getInitiativeRoute, { params: { id }, signal }),
  },
];
