import { z } from "@hono/zod-openapi";

export const ProjectId = z.uuid().brand<"ProjectId">().openapi("ProjectId");
export type ProjectId = z.infer<typeof ProjectId>;

export const projectKeyPattern = /^[A-Z][A-Z0-9]{1,9}$/;

export const ProjectKey = z
  .string()
  .regex(projectKeyPattern, {
    error: "Use 2 to 10 uppercase letters or digits, starting with a letter.",
  })
  .brand<"ProjectKey">()
  .openapi("ProjectKey", { example: "ENG" });
export type ProjectKey = z.infer<typeof ProjectKey>;

export const ProjectRole = z.enum(["admin", "member"]).openapi("ProjectRole");
export type ProjectRole = z.infer<typeof ProjectRole>;

export const colorPattern = /^#[0-9a-f]{6}$/;

export const Color = z
  .string()
  .regex(colorPattern, { error: "Use a lowercase hex color such as #5e6ad2." })
  .openapi("Color", { example: "#5e6ad2" });
