import { z } from "@hono/zod-openapi";

export const StatusId = z.uuid().brand<"StatusId">().openapi("StatusId");
export type StatusId = z.infer<typeof StatusId>;

export const StatusType = z
  .enum(["triage", "backlog", "unstarted", "started", "completed", "canceled"])
  .openapi("StatusType");
export type StatusType = z.infer<typeof StatusType>;
