import { z } from "@hono/zod-openapi";

export const LabelGroupId = z
  .uuid()
  .brand<"LabelGroupId">()
  .openapi("LabelGroupId");
export type LabelGroupId = z.infer<typeof LabelGroupId>;

export const LabelId = z.uuid().brand<"LabelId">().openapi("LabelId");
export type LabelId = z.infer<typeof LabelId>;
