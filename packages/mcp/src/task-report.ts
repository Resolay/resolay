import {
  ActivityTasksQuery,
  ActorId,
  listActivityTasksRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { z } from "zod";

export const TaskReportInput = z.strictObject({
  since: ActivityTasksQuery.shape.since,
  joined: z.boolean().default(true),
  view: ActivityTasksQuery.shape.view,
  includeQuiet: z.boolean().default(false),
  outcome: z
    .enum(["all", "completed", "canceled", "closed", "open"])
    .default("all"),
  by: ActorId.optional(),
});
type TaskReportInput = z.output<typeof TaskReportInput>;

export function reportRefusal({ by, outcome }: TaskReportInput) {
  return by && outcome !== "completed" && outcome !== "canceled"
    ? "Choose completed or canceled with by."
    : undefined;
}

export async function taskReport(
  client: Client,
  { since, joined, view, includeQuiet, outcome: filter, by }: TaskReportInput,
  signal?: AbortSignal,
) {
  const report = await client.request(listActivityTasksRoute, {
    query: {
      mode: "report",
      since,
      joined: joined ? "true" : "false",
      view,
      includeQuiet: includeQuiet ? "true" : undefined,
    },
    ...(signal && { signal }),
  });
  if (!("quietOpen" in report)) throw new Error("Expected a task report.");
  const includeOpen = filter === "all" || filter === "open";
  const quietOpen = includeOpen ? report.quietOpen : 0;
  const counts = { completed: 0, canceled: 0, open: quietOpen };
  const rows = [];
  for (const row of report.rows) {
    const { outcome, closer, openMs, agentMs, waitMs } = row;
    if (by && closer?.id !== by) continue;
    const closed = filter === "closed" && outcome !== "open";
    if (filter !== "all" && outcome !== filter && !closed) continue;
    const { identifier } = row.task;
    counts[outcome]++;
    rows.push({ identifier, outcome, closer, openMs, agentMs, waitMs });
  }
  const scope = { since, joined, view: report.view, asOf: report.asOf };
  const notice = "Approximate milliseconds. Unknown times are null.";
  return { ...scope, counts, quietOpen, notice, rows };
}
