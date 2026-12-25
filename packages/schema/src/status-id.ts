import { z } from "@hono/zod-openapi";

export const StatusId = z.uuid().brand<"StatusId">().openapi("StatusId");
export type StatusId = z.infer<typeof StatusId>;
