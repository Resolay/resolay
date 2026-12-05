import { z } from "@hono/zod-openapi";

export const Scope = z
  .enum(["read", "tasks:write", "comments:write", "webhooks:manage", "admin"])
  .openapi("Scope");
export type Scope = z.infer<typeof Scope>;

export const TokenId = z.uuid().brand<"TokenId">().openapi("TokenId");
export type TokenId = z.infer<typeof TokenId>;

export const PersonalAccessToken = z
  .object({
    id: TokenId,
    name: z.string(),
    prefix: z.string().openapi({ example: "rsl_pat_3xK9vQ2m" }),
    scopes: z.array(Scope),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime().nullable(),
    lastUsedAt: z.iso.datetime().nullable(),
  })
  .openapi("PersonalAccessToken");
export type PersonalAccessToken = z.infer<typeof PersonalAccessToken>;

export const CreatePersonalAccessToken = z
  .object({
    name: z.string().trim().min(1).max(100),
    scopes: z.array(Scope).min(1),
    expiresInDays: z.number().int().min(1).max(3650).nullable().default(90),
  })
  .openapi("CreatePersonalAccessToken");
export type CreatePersonalAccessToken = z.infer<
  typeof CreatePersonalAccessToken
>;

export const CreatedPersonalAccessToken = PersonalAccessToken.extend({
  secret: z.string().openapi({ example: "rsl_pat_3xK9vQ2m..." }),
}).openapi("CreatedPersonalAccessToken");
export type CreatedPersonalAccessToken = z.infer<
  typeof CreatedPersonalAccessToken
>;
