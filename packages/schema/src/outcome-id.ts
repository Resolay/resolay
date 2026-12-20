import { z } from "@hono/zod-openapi";

export const OutcomeId = z.uuid().brand<"OutcomeId">().openapi("OutcomeId");
export type OutcomeId = z.infer<typeof OutcomeId>;
