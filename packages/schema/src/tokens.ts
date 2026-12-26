import { z } from "@hono/zod-openapi";
import type { WorkspaceRole } from "./actors.ts";
import { brandedId } from "./branded-id.ts";

export const Scope = z
  .enum(["read", "tasks:write", "comments:write", "webhooks:manage", "admin"])
  .openapi("Scope");
export type Scope = z.infer<typeof Scope>;

export type ScopeHolder = WorkspaceRole | "agent";

const heldBy: Record<Scope, Record<ScopeHolder, boolean>> = {
  read: { admin: true, member: true, agent: true },
  "tasks:write": { admin: true, member: true, agent: true },
  "comments:write": { admin: true, member: true, agent: true },
  "webhooks:manage": { admin: true, member: true, agent: false },
  admin: { admin: true, member: false, agent: false },
};

export function scopesHeldBy(holder: ScopeHolder): ReadonlySet<Scope> {
  return new Set(Scope.options.filter((scope) => heldBy[scope][holder]));
}

export const TokenId = brandedId("TokenId");
export type TokenId = z.infer<typeof TokenId>;

export const PersonalAccessToken = z
  .object({
    id: TokenId,
    name: z.string(),
    prefix: z.string().openapi({ example: "rsp_3xK9vQ2m" }),
    scopes: z.array(Scope),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime().nullable(),
    lastUsedAt: z.iso.datetime().nullable(),
  })
  .openapi("PersonalAccessToken");
export type PersonalAccessToken = z.infer<typeof PersonalAccessToken>;

const TokenName = z.string().trim().min(1).max(100);
const ExpiresInDays = z.number().int().min(1).max(3650).nullable();

export const CreatePersonalAccessToken = z
  .object({
    name: TokenName,
    scopes: z.array(Scope).min(1).max(32),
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

export const AgentToken = z
  .object({
    id: TokenId,
    prefix: z.string().openapi({ example: "rso_7pQ2wN4c" }),
    scopes: z.array(Scope),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    lastUsedAt: z.iso.datetime().nullable(),
  })
  .openapi("AgentToken");
export type AgentToken = z.infer<typeof AgentToken>;
