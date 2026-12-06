import { z } from "@hono/zod-openapi";

export const Scope = z
  .enum(["read", "tasks:write", "comments:write", "webhooks:manage", "admin"])
  .openapi("Scope");
export type Scope = z.infer<typeof Scope>;

export const TokenId = z.uuid().brand<"TokenId">().openapi("TokenId");
export type TokenId = z.infer<typeof TokenId>;

const tokenFields = {
  id: TokenId,
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(Scope),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
};

export const PersonalAccessToken = z
  .object({
    ...tokenFields,
    prefix: z.string().openapi({ example: "rsp_3xK9vQ2m" }),
  })
  .openapi("PersonalAccessToken");
export type PersonalAccessToken = z.infer<typeof PersonalAccessToken>;

const TokenName = z.string().trim().min(1).max(100);
const ExpiresInDays = z.number().int().min(1).max(3650).nullable();

export const CreatePersonalAccessToken = z
  .object({
    name: TokenName,
    scopes: z.array(Scope).min(1),
    expiresInDays: ExpiresInDays.default(90),
  })
  .openapi("CreatePersonalAccessToken");
export type CreatePersonalAccessToken = z.infer<
  typeof CreatePersonalAccessToken
>;

export const CreatedPersonalAccessToken = PersonalAccessToken.extend({
  secret: z.string().openapi({ example: "rsp_3xK9vQ2m..." }),
}).openapi("CreatedPersonalAccessToken");
export type CreatedPersonalAccessToken = z.infer<
  typeof CreatedPersonalAccessToken
>;

export const AgentToken = z.object(tokenFields).openapi("AgentToken");
export type AgentToken = z.infer<typeof AgentToken>;

export const CreateAgentToken = z
  .object({
    name: TokenName,
    scopes: z.array(Scope).min(1).openapi({
      description: "At most `read`, `tasks:write`, and `comments:write`.",
    }),
    expiresInDays: ExpiresInDays.default(null).openapi({
      description: "Null, the default, never expires.",
    }),
  })
  .openapi("CreateAgentToken");
export type CreateAgentToken = z.infer<typeof CreateAgentToken>;

export const CreatedAgentToken = AgentToken.extend({
  secret: z.string(),
}).openapi("CreatedAgentToken");
export type CreatedAgentToken = z.infer<typeof CreatedAgentToken>;
