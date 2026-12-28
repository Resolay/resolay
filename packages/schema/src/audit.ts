import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, ActorSummary } from "./actors.ts";
import { authenticated, unauthenticatedResponse } from "./auth.ts";
import { PageQuery, page } from "./pagination.ts";
import { validationResponse } from "./problem.ts";
import { ProjectId } from "./projects.ts";
import { BooleanQuery } from "./tasks.ts";
import { ownerOnlyResponse } from "./users.ts";

export const auditEntryTypes = {
  setup:
    "The workspace and its break-glass admin were created through the setup page or server CLI, a setup token was wrong, or an attempt was refused after too many wrong tokens from the client address.",
  login:
    "A person signed in with a password or a sign-in link, or the attempt failed or was refused. A successful two-factor sign-in records the method in secondFactor.",
  logout: "A person signed out, which ended their browser session.",
  inviteAccept:
    "A person accepted an invite with a password and joined the workspace.",
  adminCreate: "The server CLI created an admin after setup.",
  resetPassword:
    "The server CLI set a new password for a person and ended their sessions, personal access tokens, and OAuth connections.",
  setPolicy: "An admin turned password sign-in on or off.",
  auditRetentionChange:
    "An admin changed the number of days that audit entries are kept.",
  transferBreakGlass:
    "The server CLI made another person the break-glass admin.",
  breakGlass: "The server CLI printed a one-time sign-in link for an admin.",
  deactivate: "The server CLI deactivated a person and ended their access.",
  userUpdate:
    "An admin changed a person's role, or deactivated or reactivated them, or a person changed their own display name.",
  ssoLogin:
    "A person signed in through single sign-on, or the attempt failed or was refused.",
  ssoLink:
    "A person linked a single sign-on identity to their account, or the attempt failed or was refused.",
  ssoUnlink:
    "A person unlinked a single sign-on identity from their account, or was refused because it was their last way to sign in.",
  identityProviderChange:
    "An admin added, changed, or deleted a single sign-on identity provider.",
  clientAuth:
    "The client authentication of an agent or an MCP client at the token or revoke endpoint failed, or was blocked after too many failures.",
  totpEnable:
    "A person turned on two-factor authentication with an authenticator app.",
  totpDisable: "A person turned off two-factor authentication.",
  totpReset:
    "An admin or the server CLI removed a person's two-factor authentication.",
  recoveryCodesRegenerate: "A person replaced their two-factor recovery codes.",
  oauthAuthorize:
    "A person approved an MCP client's OAuth sign-in on the consent page, which lets the client act for them or, when a workspace admin chose an agent, as that agent. Records the client ID and the scopes, and for an agent the grant, the approver, and the agent.",
  oauthClientPolicyChange:
    "An admin turned Only OAuth clients allowed by an admin on or off.",
  oauthClientDocumentApprove:
    "An admin approved an OAuth client's metadata document, or approved it again, for MCP sign-in.",
  oauthClientDocumentDisable:
    "An admin disabled the approval of an OAuth client's metadata document, which ended every connection made with it.",
  oauthClientAccessChange:
    "An admin changed the maximum access of an OAuth client or of an approved metadata document.",
  oauthClientRegister: "An admin registered an OAuth client for MCP sign-in.",
  oauthClientDisable:
    "An admin disabled an OAuth client, which ended every connection made with it.",
  oauthClientEnable: "An admin enabled an OAuth client again.",
  oauthClientSecretRotate: "An admin replaced an OAuth client's secret.",
  oauthRevoke:
    "An MCP client's OAuth access as a person or as an agent ended. The client or the person who approved it revoked it, or the client presented a used refresh token outside its 30-minute repeat, with `reason` `refresh-reuse`. A connection that acts as an agent also ends when an admin revokes it, with `agent-deactivated` when the agent is deactivated, with `approver-deactivated` or `approver-lost-admin` when its approver is deactivated or stops being a workspace admin, and with `password-reset` when the server CLI resets the approver's password. Records the client ID and the scopes, and for an agent the grant, the approver, and the agent.",
  teamCreationChange: "The setting for who can create teams changed.",
  teamVisibilityChange: "A team changed between private and public.",
  githubConnect:
    "A workspace owner connected the server to a GitHub App. Records the app's ID, slug, and account.",
  githubDisconnect:
    "A workspace owner disconnected the server from its GitHub App, which deleted its key, secrets, and repositories.",
  githubSecretChange:
    "A workspace owner replaced the GitHub App's private key or webhook secret.",
  teamDelete: "A team was deleted. Records its team ID and deletion deadline.",
  teamRestore:
    "A team was restored. Records its team ID and deletion deadline.",
  teamPurge:
    "The system permanently removed a team. Records its team ID and deletion deadline.",
} as const;

export type AuditEntryType = keyof typeof auditEntryTypes;

export const AuditEntryType = z
  .enum(Object.keys(auditEntryTypes) as AuditEntryType[])
  .openapi("AuditEntryType");

export const TeamLifecycleAuditMetadata = z.object({
  teamId: ProjectId,
  deletionDeadline: z.iso.datetime(),
});

export const AuditEntry = z
  .object({
    id: z.uuid(),
    type: AuditEntryType,
    createdAt: z.iso.datetime(),
    actor: z.union([ActorSummary, z.null()]).openapi({
      description: "The person or agent who acted, when present.",
    }),
    systemActorId: ActorId.optional().openapi({
      description: "The system actor for a team removal at its deadline.",
    }),
    ip: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()).openapi({
      description:
        "What the entry recorded. Its keys depend on the type. `outcome` is `success`, `failure`, or `denied`. `userId` names the person acted on when they are not the actor, and `providerId` the identity provider. A successful `login` with a second factor records `secondFactor` as `totp` for an authenticator code or `recoveryCode` for a recovery code.",
    }),
    requestInformation: z
      .object({ userAgent: z.string().nullable() })
      .nullable()
      .openapi({
        description: "Null when the entry stored no user agent.",
      }),
  })
  .openapi("AuditEntry");
export type AuditEntry = z.infer<typeof AuditEntry>;

export const AuditEntryTypeDescription = z
  .object({ type: AuditEntryType, description: z.string() })
  .openapi("AuditEntryTypeDescription");
export type AuditEntryTypeDescription = z.infer<
  typeof AuditEntryTypeDescription
>;

const AuditEntryTypeList = z
  .string()
  .transform((list) => list.split(","))
  .pipe(z.array(AuditEntryType));

const AuditTimestamp = z.iso
  .datetime({ offset: true })
  .regex(/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-])/)
  .regex(
    /(?:Z|\+(?:(?:0\d|1[0-3]):[0-5]\d|14:00)|-(?:(?:0\d|1[01]):[0-5]\d|12:00))$/,
  )
  .openapi({ format: "date-time" });

export const AuditEntryQuery = PageQuery.extend({
  type: AuditEntryTypeList.default([]).openapi({
    type: "string",
    description:
      "Keeps the entries of these types, given as a comma-separated list such as `login,ssoLogin`.",
  }),
  actorId: ActorId.optional().openapi({
    description: "Keeps the entries that this actor made.",
  }),
  ip: z.union([z.ipv4(), z.ipv6()]).optional().openapi({
    type: "string",
    description: "Keeps the entries from this IPv4 or IPv6 address.",
  }),
  createdAfter: AuditTimestamp.optional().openapi({
    description:
      "Keeps the entries created after this time, given with a year from 0001 onward, at most six fractional-second digits, and `Z` or a UTC offset from `-12:00` through `+14:00`. Percent-encode the offset sign in the query string, as in `%2B09:00`.",
  }),
  createdBefore: AuditTimestamp.optional().openapi({
    description:
      "Keeps the entries created before this time, given with a year from 0001 onward, at most six fractional-second digits, and `Z` or a UTC offset from `-12:00` through `+14:00`. Percent-encode the offset sign in the query string, as in `%2B09:00`.",
  }),
  hideSignIns: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "`true` leaves out the `login` and `ssoLogin` entries whose outcome is `success`.",
  }),
});
export type AuditEntryQuery = z.infer<typeof AuditEntryQuery>;

export const listAuditEntriesRoute = createRoute({
  method: "get",
  path: "/api/v1/audit-entries",
  operationId: "listAuditEntries",
  security: authenticated,
  request: { query: AuditEntryQuery },
  responses: {
    200: {
      description:
        "The audit entries of the last `auditRetentionDays` days, a workspace setting, newest first. Older entries are left out.",
      content: { "application/json": { schema: page(AuditEntry) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: ownerOnlyResponse,
  },
});

export const listAuditEntryTypesRoute = createRoute({
  method: "get",
  path: "/api/v1/audit-entry-types",
  operationId: "listAuditEntryTypes",
  security: authenticated,
  responses: {
    200: {
      description: "Every audit entry type with what it records.",
      content: {
        "application/json": {
          schema: z.object({ data: z.array(AuditEntryTypeDescription) }),
        },
      },
    },
    401: unauthenticatedResponse,
    403: ownerOnlyResponse,
  },
});
