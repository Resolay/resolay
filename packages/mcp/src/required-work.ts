import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  InitiativeId,
  listInitiativeTasksRoute,
  planningNotice,
  requiredWorkPagesNotice,
  visibleWorkNotice,
} from "@resolay/schema";
import type { Client, RequestOptions } from "@resolay/sdk";
import { z } from "zod";

const definition = {
  description: `${planningNotice} List the tasks that an initiative requires, with the counts of the whole initiative. Pass \`bucket\` to get the tasks behind one count. To see what is left, read both \`remaining\` and \`needsReview\`. ${visibleWorkNotice} ${requiredWorkPagesNotice}`,
  inputSchema: z.strictObject({
    initiativeId: InitiativeId.describe(
      "An initiative ID from list_initiatives.",
    ),
    ...listInitiativeTasksRoute.request.query.shape,
  }),
};

export function registerRequiredWorkTool(
  register: (
    name: "list_initiative_tasks",
    tool: typeof definition,
    callback: ToolCallback<typeof definition.inputSchema>,
  ) => void,
  read: (
    options: RequestOptions<typeof listInitiativeTasksRoute>,
  ) => Promise<CallToolResult>,
): void {
  register(
    "list_initiative_tasks",
    definition,
    ({ initiativeId: id, ...query }) => read({ params: { id }, query }),
  );
}

export const requiredWorkTemplate = (client: Client) => ({
  kind: "initiatives",
  suffix: "/tasks",
  label: "Tasks of an initiative",
  description: `${planningNotice} The first 200 required tasks. ${visibleWorkNotice} ${requiredWorkPagesNotice}`,
  id: InitiativeId,
  read: (id: string, signal: AbortSignal) =>
    client.request(listInitiativeTasksRoute, {
      params: { id },
      query: { limit: 200 },
      signal,
    }),
});
