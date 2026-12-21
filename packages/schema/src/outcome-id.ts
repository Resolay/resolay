import { z } from "@hono/zod-openapi";

export const OutcomeId = z
  .uuid()
  .toLowerCase()
  .brand<"OutcomeId">()
  .openapi("OutcomeId");
export type OutcomeId = z.infer<typeof OutcomeId>;
