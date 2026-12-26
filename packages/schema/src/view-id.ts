import type { z } from "@hono/zod-openapi";
import { brandedId } from "./branded-id.ts";

export const ViewId = brandedId("ViewId");
export type ViewId = z.infer<typeof ViewId>;
