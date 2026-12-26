import { z } from "@hono/zod-openapi";
import { brandedId } from "./branded-id.ts";

export const ActorId = brandedId("ActorId");
export type ActorId = z.infer<typeof ActorId>;

export const ActorKind = z
  .enum(["human", "agent", "system"])
  .openapi("ActorKind");
export type ActorKind = z.infer<typeof ActorKind>;

export const Email = z
  .email()
  .max(254)
  .transform((email) => email.toLowerCase())
  .brand<"Email">()
  .openapi("Email", { type: "string", format: "email" });
export type Email = z.infer<typeof Email>;

export const systemHandle = "system";

export const Handle = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,38}$/, {
    error:
      "Use 1 to 39 lowercase letters, digits, hyphens, or underscores, starting with a letter or digit.",
  })
  .refine((handle) => handle !== systemHandle, {
    error: `The handle "${systemHandle}" is reserved.`,
  })
  .brand<"Handle">()
  .openapi("Handle", { example: "alice" });
export type Handle = z.infer<typeof Handle>;

export const DisplayName = z.string().trim().min(1).max(100);

export const Password = z
  .string()
  .min(12)
  .max(1024)
  .openapi("Password", { format: "password" });

export const WorkspaceRole = z
  .enum(["admin", "member"])
  .openapi("WorkspaceRole");
export type WorkspaceRole = z.infer<typeof WorkspaceRole>;

export const WorkspaceRoleWithOwner = z
  .enum(["owner", "admin", "member"])
  .openapi("WorkspaceRoleWithOwner", {
    description:
      "The person's role in the workspace. An owner has `role` `admin`.",
  });
export type WorkspaceRoleWithOwner = z.infer<typeof WorkspaceRoleWithOwner>;

const userFields = {
  id: ActorId,
  kind: z.literal("human"),
  handle: Handle,
  displayName: z.string(),
  email: Email,
  role: WorkspaceRole,
  breakGlass: z.boolean(),
  createdAt: z.iso.datetime(),
  deactivatedAt: z.iso.datetime().nullable(),
};

export const UserSnapshot = z
  .object({
    ...userFields,
    workspaceRole: WorkspaceRoleWithOwner.optional().openapi({
      description:
        "Absent only from an event that was stored before owners and admins had different roles.",
    }),
  })
  .openapi("User");

export const User = z
  .object({ ...userFields, workspaceRole: WorkspaceRoleWithOwner })
  .openapi("UserWithWorkspaceRole");
export type User = z.infer<typeof User>;

export const clientIdPattern = /^[0-9a-f]{32}$/;

export const Agent = z
  .object({
    id: ActorId,
    kind: z.literal("agent"),
    handle: Handle,
    displayName: z.string(),
    description: z.string(),
    ownerId: ActorId,
    clientId: z.string().regex(clientIdPattern).openapi({
      description:
        "The agent's OAuth client ID, which it sends with its client secret to `POST /oauth/token`.",
      example: "4f1c9a2be07d4c85a3e6b9d20f7c1a58",
    }),
    clientSecretCreatedAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
    deactivatedAt: z.iso.datetime().nullable(),
  })
  .openapi("Agent");
export type Agent = z.infer<typeof Agent>;

export const Actor = z
  .discriminatedUnion("kind", [UserSnapshot, Agent])
  .openapi("Actor");
export type Actor = z.infer<typeof Actor>;

export const ActorSummary = z
  .object({
    id: ActorId,
    kind: ActorKind.exclude(["system"]),
    handle: Handle,
    displayName: z.string(),
    ownerId: z.nullable(ActorId).openapi({
      description: "The person who created an agent. Null for a person.",
    }),
    deactivatedAt: z.iso.datetime().nullable(),
  })
  .openapi("ActorSummary");
export type ActorSummary = z.infer<typeof ActorSummary>;
