import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  createInitiativeRoute,
  getInitiativeRoute,
  InitiativeId,
  listInitiativesRoute,
  OutcomeId,
  planningNotice,
  replayNotice,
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

const { headers, body } = createInitiativeRoute.request;
const fields = body.content["application/json"].schema.shape;
const outcomeId = OutcomeId.describe("A project ID from list_outcomes.");

export function registerInitiativeTools(
  register: Register,
  answer: Answer,
  client: Client,
  signal: AbortSignal,
): void {
  register(
    "list_initiatives",
    {
      description: `${planningNotice} List the initiatives of a home project, newest first, withdrawn ones included. Pass the \`etag\` of the answer to save_initiative.`,
      inputSchema: z.strictObject({
        outcomeId,
        ...listInitiativesRoute.request.query.shape,
      }),
    },
    ({ outcomeId: id, ...query }) =>
      answer(() =>
        client.request(listInitiativesRoute, { params: { id }, query, signal }),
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
      description: `${planningNotice} Create an initiative in its home project. Everyone who can open the project, now or later, sees the name, goal, owner and target date, so leave out facts from private teams. Name only tasks that you were asked to include. After a lost answer or a 5xx other than planning-suspended, repeat the same call with the same idempotencyKey. A 404 on a repeat means that you can no longer open it, although it may be saved. After a 412, call list_initiatives again before you decide.`,
      inputSchema: z.strictObject({
        outcomeId,
        ...fields,
        ownerId: fields.ownerId.describe(
          "A person or agent ID from list_users.",
        ),
        taskIds: fields.taskIds.describe(
          "Task UUIDs from full list_tasks rows (compact: false), all in the home project.",
        ),
        idempotencyKey: headers.shape["idempotency-key"].describe(
          "A new key for each new decision. Keep it to repeat the same call.",
        ),
        ifMatch: headers.shape["if-match"].describe(
          "The etag from list_initiatives, unchanged, with its quotes.",
        ),
      }),
    },
    ({ outcomeId: id, idempotencyKey, ifMatch, ...initiative }) =>
      answer(async () => {
        const replayed = {};
        const saved = await client.request(createInitiativeRoute, {
          params: { id },
          headers: { "idempotency-key": idempotencyKey, "if-match": ifMatch },
          body: initiative,
          signal,
          onReplayed: () => Object.assign(replayed, { notice: replayNotice }),
        });
        return { ...saved, ...replayed };
      }),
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
