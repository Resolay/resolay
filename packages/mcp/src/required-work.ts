import {
  InitiativeId,
  listInitiativeTasksRoute,
  requiredWorkPagesNotice,
  visibleWorkNotice,
} from "@resolay/schema";
import type { RequestOptions } from "@resolay/sdk";
import { z } from "zod";
import type { Read } from "./planned-writes.ts";

const definition = {
  description: `List the tasks that an initiative requires, with the counts of the whole initiative. Pass \`bucket\` to get the tasks behind one count. To see what is left, read both \`remaining\` and \`needsReview\`. ${visibleWorkNotice} ${requiredWorkPagesNotice}`,
  inputSchema: z.strictObject({
    initiativeId: InitiativeId.describe(
      "An initiative ID from list_initiatives.",
    ),
    ...listInitiativeTasksRoute.request.query.shape,
  }),
};

export function registerRequiredWorkTool(
  read: Read<"list_initiative_tasks">,
  listTasks: (
    options: RequestOptions<typeof listInitiativeTasksRoute>,
  ) => Promise<Record<string, unknown>>,
): void {
  read(
    "list_initiative_tasks",
    definition,
    ({ initiativeId: id, ...query }, signal) =>
      listTasks({ params: { id }, query, signal }),
  );
}
