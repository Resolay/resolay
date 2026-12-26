import type { z } from "@hono/zod-openapi";
import { brandedId } from "./branded-id.ts";

export const StatusId = brandedId("StatusId");
export type StatusId = z.infer<typeof StatusId>;
