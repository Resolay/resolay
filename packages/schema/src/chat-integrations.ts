import { z } from "@hono/zod-openapi";
import type { EventType } from "./events.ts";

export const ChatIntegrationId = z
  .uuid()
  .brand<"ChatIntegrationId">()
  .openapi("ChatIntegrationId");
export type ChatIntegrationId = z.infer<typeof ChatIntegrationId>;

export const ChatTarget = z.enum(["discord", "slack"]).openapi("ChatTarget");
export type ChatTarget = z.infer<typeof ChatTarget>;

export const ChatEventType = z
  .enum([
    "task.created",
    "task.assigned",
    "task.delegated",
    "task.unblocked",
    "task.children_resolved",
    "task.updated",
    "comment.created",
  ] as const satisfies readonly EventType[])
  .openapi("ChatEventType");
export type ChatEventType = z.infer<typeof ChatEventType>;
