import {
  type ActorId,
  AuditEntryType,
  ChatEventType,
  type ChatIntegrationId,
  ChatTarget,
  type CommentId,
  CommentType,
  clientIdPattern,
  colorPattern,
  DeliveryState,
  type DependencyId,
  DisabledReason,
  type Email,
  type FavoriteId,
  type LabelGroupId,
  type LabelId,
  type McpEndpoint,
  mcpEndpoints,
  type NotificationId,
  type NotificationSettings,
  NotificationType,
  OAuthAccess,
  OutcomeHealth,
  type OutcomeId,
  type OutcomeNoticeId,
  OutcomeNoticeKind,
  OutcomeState,
  type OutcomeUpdateId,
  type ProjectId,
  ProjectRole,
  type PullRequestDetails,
  type PullRequestLinkKind,
  type PullRequestStage,
  PushChannel,
  type PushSubscriptionId,
  projectKeyPattern,
  type ReactionEmoji,
  Scope,
  type StatusId,
  StatusType,
  type SubjectType,
  type TaskChangeId,
  type TaskChanges,
  type TaskId,
  type TaskTemplate,
  TeamViewType,
  TeamVisibility,
  type ViewCondition,
  type ViewDisplay,
  type ViewId,
  type ViewPreferencesId,
  ViewPreferencesType,
  ViewType,
  type WebhookFilter,
  WorkspaceRole,
  type WorkspaceView,
} from "@resolay/schema";
import { isNull, type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  inet,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export type NotificationRecipient = {
  userId: ActorId;
  type: NotificationType;
  commentId?: CommentId;
};

export type EventConnection = {
  grantId: string;
  approvedBy: string;
  agentId?: string;
  clientId: string;
  clientName: string;
};

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

const instant = () => timestamp({ withTimezone: true, mode: "date" });

const uuidv7 = () => uuid().default(sql`uuidv7()`);

function literalList(values: readonly string[]): SQL {
  if (values.some((value) => !/^[a-zA-Z_:./]+$/.test(value))) {
    throw new Error(`Not a plain enum value list: ${values.join(", ")}`);
  }
  return sql.raw(values.map((value) => `'${value}'`).join(", "));
}

function matches(column: AnyPgColumn, pattern: RegExp): SQL {
  if (pattern.flags !== "" || pattern.source.includes("'")) {
    throw new Error(`Not a plain pattern: ${pattern}`);
  }
  return sql`${column} ~ ${sql.raw(`'${pattern.source}'`)}`;
}

export const workspace = pgTable(
  "workspace",
  {
    id: smallint().primaryKey().default(1),
    name: text().notNull(),
    agentGuidance: text(),
    settings: jsonb().notNull().default({}),
    restoreGeneration: uuid().notNull().defaultRandom(),
  },
  (table) => [check("workspace_singleton", sql`${table.id} = 1`)],
);

export const setupToken = pgTable(
  "setup_token",
  {
    id: smallint().primaryKey().default(1),
    tokenHash: bytea().notNull(),
  },
  (table) => [check("setup_token_singleton", sql`${table.id} = 1`)],
);

export const uniqueConstraint = {
  actorHandle: "actor_handle_unique",
  userEmail: "app_user_email_unique",
  identityProviderSlug: "identity_provider_slug_unique",
  identitySubject: "user_identity_provider_subject",
  projectKey: "project_key_unique",
  statusName: "status_project_name",
  templateName: "task_template_name",
  labelGroupName: "label_group_scope_name",
  labelName: "label_scope_name",
} as const;

export const actorKind = pgEnum("actor_kind", ["human", "agent", "system"]);

export const actor = pgTable(
  "actor",
  {
    id: uuidv7().primaryKey(),
    kind: actorKind().notNull(),
    handle: text().notNull().unique(uniqueConstraint.actorHandle),
    displayName: text().notNull(),
    avatarUrl: text(),
    createdAt: instant().notNull().defaultNow(),
    deactivatedAt: instant(),
  },
  (table) => [
    unique("actor_id_kind").on(table.id, table.kind),
    uniqueIndex("actor_one_system")
      .on(table.kind)
      .where(sql`${table.kind} = 'system'`),
    check(
      "actor_handle_format",
      sql`${table.handle} ~ '^[a-z0-9][a-z0-9_-]{0,38}$'`,
    ),
  ],
);

export const workspaceRole = WorkspaceRole.options;

export const appUser = pgTable(
  "app_user",
  {
    actorId: uuid().primaryKey(),
    kind: actorKind().notNull().default("human"),
    email: text().notNull().unique(uniqueConstraint.userEmail).$type<Email>(),
    emailTrusted: boolean().notNull().default(true),
    role: text().notNull().$type<WorkspaceRole>(),
    passwordHash: text(),
    breakGlass: boolean().notNull().default(false),
    owner: boolean().notNull().default(false),
  },
  (table) => [
    check("app_user_is_human", sql`${table.kind} = 'human'`),
    check(
      "app_user_email_lowercase",
      sql`${table.email} = lower(${table.email})`,
    ),
    check(
      "app_user_role",
      sql`${table.role} IN (${literalList(workspaceRole)})`,
    ),
    check(
      "app_user_break_glass_is_password_admin",
      sql`NOT ${table.breakGlass} OR (${table.role} = 'admin' AND ${table.passwordHash} IS NOT NULL)`,
    ),
    check(
      "app_user_owner_is_admin",
      sql`NOT ${table.owner} OR ${table.role} = 'admin'`,
    ),
    check(
      "app_user_break_glass_is_owner",
      sql`NOT ${table.breakGlass} OR ${table.owner}`,
    ),
    unique("app_user_actor_break_glass").on(table.actorId, table.breakGlass),
    foreignKey({
      name: "app_user_actor",
      columns: [table.actorId, table.kind],
      foreignColumns: [actor.id, actor.kind],
    }),
    uniqueIndex("app_user_one_break_glass")
      .on(table.breakGlass)
      .where(sql`${table.breakGlass}`),
  ],
);

export const agent = pgTable(
  "agent",
  {
    actorId: uuid().primaryKey(),
    kind: actorKind().notNull().default("agent"),
    ownerId: uuid()
      .notNull()
      .references(() => appUser.actorId),
    description: text().notNull().default(""),
    clientId: text().notNull().unique("agent_client_id_unique"),
    clientSecretHash: bytea()
      .notNull()
      .unique("agent_client_secret_hash_unique"),
    clientSecretCreatedAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check("agent_is_agent", sql`${table.kind} = 'agent'`),
    check("agent_client_id_format", matches(table.clientId, clientIdPattern)),
    foreignKey({
      name: "agent_actor",
      columns: [table.actorId, table.kind],
      foreignColumns: [actor.id, actor.kind],
    }),
    index("agent_owner").on(table.ownerId),
  ],
);

export const sessionOrigins = ["password", "sso", "link"] as const;

export const webSession = pgTable(
  "web_session",
  {
    idHash: bytea().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId),
    createdAt: instant().notNull().defaultNow(),
    expiresAt: instant().notNull(),
    endsAt: instant().notNull().default(sql`now() + interval '30 days'`),
    ip: inet(),
    userAgent: text(),
    openedWith: text({ enum: sessionOrigins }),
  },
  (table) => [
    index("web_session_user").on(table.userId),
    check(
      "web_session_opened_with",
      sql`${table.openedWith} IN (${literalList(sessionOrigins)})`,
    ),
  ],
);

export const knownBrowser = pgTable(
  "known_browser",
  {
    id: uuidv7().primaryKey(),
    tokenHash: bytea().notNull().unique("known_browser_token_hash_unique"),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId),
    createdAt: instant().notNull().defaultNow(),
    expiresAt: instant().notNull(),
    failures: integer().notNull().default(0),
  },
  (table) => [index("known_browser_user").on(table.userId, table.createdAt)],
);

export const oauthClientAuthMethods = [
  "none",
  "client_secret_basic",
  "client_secret_post",
] as const;

export type OAuthClientAuthMethod = (typeof oauthClientAuthMethods)[number];

const oauthClientRegistrations = ["document", "dynamic", "admin"] as const;
export type OAuthClientSource = (typeof oauthClientRegistrations)[number];

export const oauthClient = pgTable(
  "oauth_client",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    redirectUris: text().array().notNull(),
    authMethod: text().notNull().$type<OAuthClientAuthMethod>(),
    secretHash: bytea().unique("oauth_client_secret_hash_unique"),
    metadataExpiresAt: instant(),
    fetchedAt: instant(),
    registration: text().notNull().$type<OAuthClientSource>(),
    maximumAccess: text().notNull().default("full").$type<OAuthAccess>(),
    createdBy: uuid().references(() => actor.id),
    disabledAt: instant(),
    createdAt: instant().notNull().defaultNow(),
    lastGrantedAt: instant(),
  },
  (table) => [
    check(
      "oauth_client_auth_method",
      sql`${table.authMethod} IN (${literalList(oauthClientAuthMethods)})`,
    ),
    check(
      "oauth_client_secret_unless_public",
      sql`(${table.authMethod} = 'none') = (${table.secretHash} IS NULL)`,
    ),
    check(
      "oauth_client_registration",
      sql`${table.registration} IN (${literalList(oauthClientRegistrations)})`,
    ),
    check(
      "oauth_client_maximum_access",
      sql`${table.maximumAccess} IN (${literalList(OAuthAccess.options)})`,
    ),
    check(
      "oauth_client_only_admin_maximum_access",
      sql`${table.registration} = 'admin' OR ${table.maximumAccess} = 'full'`,
    ),
    check(
      "oauth_client_document_expires",
      sql`(${table.registration} = 'document') = (${table.metadataExpiresAt} IS NOT NULL)`,
    ),
    check(
      "oauth_client_admin_creator",
      sql`(${table.registration} = 'admin') = (${table.createdBy} IS NOT NULL)`,
    ),
    check(
      "oauth_client_only_admin_disabled",
      sql`${table.disabledAt} IS NULL OR ${table.registration} = 'admin'`,
    ),
    check(
      "oauth_client_metadata_document_is_public",
      sql`${table.metadataExpiresAt} IS NULL OR ${table.authMethod} = 'none'`,
    ),
  ],
);

export const oauthClientApproval = pgTable(
  "oauth_client_approval",
  {
    id: uuidv7().primaryKey(),
    clientId: text().notNull().unique(),
    name: text().notNull(),
    redirectUris: text().array().notNull(),
    approvedBy: uuid()
      .notNull()
      .references(() => actor.id),
    approvedAt: instant().notNull(),
    maximumAccess: text().notNull().default("full").$type<OAuthAccess>(),
    disabledAt: instant(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check(
      "oauth_client_approval_maximum_access",
      sql`${table.maximumAccess} IN (${literalList(OAuthAccess.options)})`,
    ),
    check(
      "oauth_client_approval_redirect_uris",
      sql`cardinality(${table.redirectUris}) BETWEEN 1 AND 20`,
    ),
  ],
);

export type OAuthGrantScopes = ["read"] | ["read", "write"];

export const oauthGrant = pgTable(
  "oauth_grant",
  {
    id: uuidv7().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId, { onDelete: "cascade" }),
    agentId: uuid().references(() => agent.actorId),
    subjectId: uuid().generatedAlwaysAs(sql`coalesce(agent_id, user_id)`),
    clientId: text()
      .notNull()
      .references(() => oauthClient.id, { onDelete: "cascade" }),
    redirectUri: text(),
    resource: text().notNull().$type<McpEndpoint>(),
    scopes: text().array().notNull().$type<OAuthGrantScopes>(),
    createdAt: instant().notNull().defaultNow(),
    lastUsedAt: instant(),
  },
  (table) => [
    check(
      "oauth_grant_resource",
      sql`${table.resource} IN (${literalList(mcpEndpoints)})`,
    ),
    check(
      "oauth_grant_scopes",
      sql`${table.scopes} IN ('{read}', '{read,write}')`,
    ),
    check(
      "oauth_grant_read_only_endpoint_reads",
      sql`${table.resource} = '/mcp' OR ${table.scopes} = '{read}'`,
    ),
    unique("oauth_grant_id_subject").on(table.id, table.subjectId),
    index("oauth_grant_user").on(table.userId, table.clientId),
    index("oauth_grant_agent")
      .on(table.agentId)
      .where(sql`${table.agentId} IS NOT NULL`),
    index("oauth_grant_client").on(table.clientId),
  ],
);

export const oauthCode = pgTable(
  "oauth_code",
  {
    codeHash: bytea().primaryKey(),
    grantId: uuid()
      .notNull()
      .references(() => oauthGrant.id, { onDelete: "cascade" }),
    redirectUri: text().notNull(),
    codeChallenge: text().notNull(),
    expiresAt: instant().notNull(),
  },
  (table) => [index("oauth_code_grant").on(table.grantId)],
);

export const apiToken = pgTable(
  "api_token",
  {
    id: uuidv7().primaryKey(),
    actorId: uuid()
      .notNull()
      .references(() => actor.id),
    kind: actorKind().notNull(),
    name: text(),
    prefix: text().notNull(),
    hash: bytea().notNull().unique("api_token_hash_unique"),
    scopes: text().array().notNull().$type<Scope[]>(),
    createdAt: instant().notNull().defaultNow(),
    expiresAt: instant(),
    lastUsedAt: instant(),
    revokedAt: instant(),
    grantId: uuid(),
  },
  (table) => {
    const personal = sql`${table.kind} = 'human' AND ${table.grantId} IS NULL`;
    return [
      check(
        "api_token_known_scopes",
        sql`${table.scopes} <@ ARRAY[${literalList(Scope.options)}]::text[]`,
      ),
      check(
        "api_token_named_only_when_personal",
        sql`(${table.name} IS NOT NULL) = (${personal})`,
      ),
      check(
        "api_token_access_token_expires",
        sql`(${personal}) OR ${table.expiresAt} IS NOT NULL`,
      ),
      foreignKey({
        name: "api_token_actor_kind",
        columns: [table.actorId, table.kind],
        foreignColumns: [actor.id, actor.kind],
      }),
      foreignKey({
        name: "api_token_grant_held_by_subject",
        columns: [table.grantId, table.actorId],
        foreignColumns: [oauthGrant.id, oauthGrant.subjectId],
      }).onDelete("cascade"),
      index("api_token_actor").on(table.actorId),
      index("api_token_grant").on(table.grantId),
    ];
  },
);

export const oauthRefreshToken = pgTable(
  "oauth_refresh_token",
  {
    hash: bytea().primaryKey(),
    grantId: uuid()
      .notNull()
      .references(() => oauthGrant.id, { onDelete: "cascade" }),
    accessTokenId: uuid().references(() => apiToken.id, {
      onDelete: "set null",
    }),
    expiresAt: instant().notNull(),
    usedAt: instant(),
    replacedBy: bytea().references((): AnyPgColumn => oauthRefreshToken.hash, {
      onDelete: "set null",
    }),
  },
  (table) => [
    index("oauth_refresh_token_grant").on(table.grantId),
    index("oauth_refresh_token_access_token").on(table.accessTokenId),
    index("oauth_refresh_token_replaced_by").on(table.replacedBy),
  ],
);

export const invite = pgTable(
  "invite",
  {
    id: uuidv7().primaryKey(),
    email: text().notNull().$type<Email>(),
    role: text().notNull().$type<WorkspaceRole>(),
    tokenHash: bytea().notNull().unique("invite_token_hash_unique"),
    createdBy: uuid()
      .notNull()
      .references(() => appUser.actorId),
    createdAt: instant().notNull().defaultNow(),
    expiresAt: instant().notNull(),
    acceptedAt: instant(),
  },
  (table) => [
    check(
      "invite_email_lowercase",
      sql`${table.email} = lower(${table.email})`,
    ),
    check("invite_role", sql`${table.role} IN (${literalList(workspaceRole)})`),
  ],
);

export const signInLink = pgTable(
  "sign_in_link",
  {
    userId: uuid()
      .primaryKey()
      .references(() => appUser.actorId, { onDelete: "cascade" }),
    tokenHash: bytea().notNull().unique("sign_in_link_token_hash_unique"),
    createdAt: instant().notNull().defaultNow(),
    expiresAt: instant().notNull(),
  },
  (table) => [
    check(
      "sign_in_link_expires_after_creation",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
);

export const identityProvider = pgTable(
  "identity_provider",
  {
    id: uuidv7().primaryKey(),
    slug: text().notNull().unique(uniqueConstraint.identityProviderSlug),
    displayName: text().notNull(),
    enabled: boolean().notNull().default(true),
    preset: text().notNull(),
    protocol: text().notNull(),
    config: jsonb().notNull().$type<unknown>(),
    metadataRevision: bigint({ mode: "bigint" }).notNull().default(sql`0`),
    emailTrust: text().notNull(),
    jit: jsonb().notNull().$type<unknown>(),
  },
  (table) => [
    check(
      "identity_provider_slug_format",
      sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]{0,62}$'`,
    ),
    check(
      "identity_provider_protocol",
      sql`${table.protocol} IN ('oidc', 'saml')`,
    ),
    check(
      "identity_provider_email_trust",
      sql`${table.emailTrust} IN ('claim', 'always', 'never')`,
    ),
  ],
);

export const userIdentity = pgTable(
  "user_identity",
  {
    id: uuidv7().primaryKey(),
    userId: uuid().notNull(),
    breakGlass: boolean().notNull().default(false),
    providerId: uuid()
      .notNull()
      .references(() => identityProvider.id, { onDelete: "cascade" }),
    subject: text().notNull(),
    emailAtLink: text().$type<Email>(),
    linkedAt: instant().notNull().defaultNow(),
    lastLoginAt: instant(),
    predatesOnePerProvider: boolean().notNull().default(false),
  },
  (table) => [
    unique(uniqueConstraint.identitySubject).on(
      table.providerId,
      table.subject,
    ),
    uniqueIndex("user_identity_one_per_provider")
      .on(table.userId, table.providerId)
      .where(sql`NOT ${table.predatesOnePerProvider}`),
    check("user_identity_never_break_glass", sql`NOT ${table.breakGlass}`),
    foreignKey({
      name: "user_identity_user_not_break_glass",
      columns: [table.userId, table.breakGlass],
      foreignColumns: [appUser.actorId, appUser.breakGlass],
    }),
    check(
      "user_identity_email_lowercase",
      sql`${table.emailAtLink} = lower(${table.emailAtLink})`,
    ),
    index("user_identity_user").on(table.userId),
  ],
);

export const ssoFlow = pgTable("sso_flow", {
  id: uuid().primaryKey().defaultRandom(),
  providerId: uuid()
    .notNull()
    .references(() => identityProvider.id, { onDelete: "cascade" }),
  expiresAt: instant().notNull(),
});

export const samlRequest = pgTable("saml_request", {
  id: text().primaryKey(),
  providerId: uuid()
    .notNull()
    .references(() => identityProvider.id, { onDelete: "cascade" }),
  expiresAt: instant().notNull(),
});

export const samlAssertion = pgTable(
  "saml_assertion",
  {
    providerId: uuid()
      .notNull()
      .references(() => identityProvider.id, { onDelete: "cascade" }),
    assertionId: text().notNull(),
    expiresAt: instant().notNull(),
  },
  (table) => [primaryKey({ columns: [table.providerId, table.assertionId] })],
);

export const userTotp = pgTable(
  "user_totp",
  {
    userId: uuid()
      .primaryKey()
      .references(() => appUser.actorId, { onDelete: "cascade" }),
    secret: bytea().notNull(),
    lastUsedStep: bigint({ mode: "number" }).notNull(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check("user_totp_last_used_step_positive", sql`${table.lastUsedStep} > 0`),
  ],
);

export const userTotpEnrollment = pgTable(
  "user_totp_enrollment",
  {
    userId: uuid()
      .primaryKey()
      .references(() => appUser.actorId, { onDelete: "cascade" }),
    completedCount: integer().notNull(),
  },
  (table) => [
    check(
      "user_totp_enrollment_completed_count_positive",
      sql`${table.completedCount} > 0`,
    ),
  ],
);

export const userRecoveryCode = pgTable(
  "user_recovery_code",
  {
    userId: uuid()
      .notNull()
      .references(() => userTotp.userId, { onDelete: "cascade" }),
    codeHash: bytea().notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.codeHash] })],
);

export const authOutcomes = ["success", "failure", "denied"] as const;

export type AuthOutcome = (typeof authOutcomes)[number];

export function failureLimitAddress(ip: AnyPgColumn | SQL): SQL {
  return sql`(CASE WHEN ${ip} << '::ffff:0.0.0.0/96'::inet THEN replace(host(${ip}), '::ffff:', '')::inet WHEN family(${ip}) = 6 THEN network(set_masklen(${ip}, 64))::inet ELSE ${ip} END)`;
}

export const authAudit = pgTable(
  "auth_audit",
  {
    id: uuidv7().primaryKey(),
    at: instant().notNull().defaultNow(),
    actorId: uuid().references(() => actor.id),
    userId: uuid(),
    providerId: uuid(),
    action: text().notNull().$type<AuditEntryType>(),
    outcome: text().notNull().$type<AuthOutcome>(),
    ip: inet(),
    userAgent: text(),
    detail: jsonb().notNull().default({}).$type<Record<string, unknown>>(),
  },
  (table) => [
    check(
      "auth_audit_known_action",
      sql`${table.action} IN (${literalList(AuditEntryType.options)})`,
    ),
    check(
      "auth_audit_known_outcome",
      sql`${table.outcome} IN (${literalList(authOutcomes)})`,
    ),
    check(
      "auth_audit_actor_only_on_success",
      sql`${table.actorId} IS NULL OR ${table.outcome} = 'success'`,
    ),
    index("auth_audit_at").on(
      table.at.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index("auth_audit_action_at").on(table.action, table.at),
    index("auth_audit_action_failure_address_at").on(
      table.action,
      failureLimitAddress(table.ip),
      table.at,
    ),
    index("auth_audit_login_email_at")
      .on(sql`(${table.detail} ->> 'email')`, table.at)
      .where(sql`${table.action} = 'login'`),
    index("auth_audit_client_auth_client_id_at")
      .on(sql`(${table.detail} ->> 'clientId')`, table.at)
      .where(sql`${table.action} = 'clientAuth'`),
    index("auth_audit_failure_user_at")
      .on(table.userId, table.at)
      .where(sql`${table.outcome} = 'failure'`),
  ],
);

const seq = () => bigint({ mode: "number" });

export const eventLogHead = pgTable(
  "event_log_head",
  {
    id: smallint().primaryKey().default(1),
    lastSeq: seq().notNull().default(0),
  },
  (table) => [check("event_log_head_singleton", sql`${table.id} = 1`)],
);

export const event = pgTable(
  "event",
  {
    seq: seq().primaryKey(),
    id: uuidv7().notNull().unique("event_id_unique"),
    type: text().notNull(),
    occurredAt: instant().notNull().defaultNow(),
    actorId: uuid().notNull(),
    actorKind: actorKind().notNull(),
    subjectType: text().notNull().$type<SubjectType>(),
    subjectId: uuid().notNull(),
    taskId: uuid(),
    projectId: uuid(),
    data: jsonb().notNull().$type<Record<string, unknown>>(),
    schemaVersion: smallint().notNull().default(1),
    involvedActorIds: uuid().array().notNull().default(sql`'{}'`),
    notifiesChannel: boolean().notNull().default(false),
    notifiedActorIds: uuid().array().notNull().default(sql`'{}'`),
    notifications: jsonb()
      .notNull()
      .default([])
      .$type<NotificationRecipient[]>(),
    teamPublic: boolean().notNull().default(false),
  },
  (table) => [
    index("event_occurred_at").on(table.occurredAt),
    index("event_task")
      .on(table.taskId, table.seq)
      .where(sql`${table.taskId} IS NOT NULL`),
  ],
);

export const connectionEvent = pgTable(
  "connection_event",
  {
    seq: seq().primaryKey(),
    eventId: uuid().notNull().unique("connection_event_event_id_unique"),
    type: text().notNull(),
    occurredAt: instant().notNull().defaultNow(),
    actorId: uuid().notNull(),
    actorKind: actorKind().notNull(),
    subjectType: text().notNull().$type<SubjectType>(),
    subjectId: uuid().notNull(),
    taskId: uuid(),
    connection: jsonb().notNull().$type<EventConnection>(),
  },
  (table) => [
    index("connection_event_occurred_at").on(table.occurredAt),
    index("connection_event_task")
      .on(table.taskId, table.seq)
      .where(sql`${table.taskId} IS NOT NULL`),
  ],
);

export const webhookResources = ["legacy", "team", "workspace"] as const;

export const webhookSubscription = pgTable(
  "webhook_subscription",
  {
    id: uuidv7().primaryKey(),
    ownerId: uuid()
      .notNull()
      .references(() => actor.id),
    ownerKind: actorKind().notNull(),
    url: text().notNull(),
    description: text().notNull().default(""),
    filter: jsonb("event_filter").notNull().$type<WebhookFilter>(),
    resource: text()
      .notNull()
      .default("legacy")
      .$type<(typeof webhookResources)[number]>(),
    teamId: uuid()
      .references(() => project.id)
      .$type<ProjectId>(),
    customHeaders: jsonb()
      .notNull()
      .default([])
      .$type<{ name: string; sealedValue: string }[]>(),
    signingSecret: bytea().notNull(),
    previousSecret: bytea(),
    secretRotatedAt: instant(),
    disabledReason: text().$type<DisabledReason>(),
    fanoutSeq: seq().notNull(),
    lastMatchedSeq: seq(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check(
      "webhook_subscription_disabled_reason",
      sql`${table.disabledReason} IN (${literalList(DisabledReason.options)})`,
    ),
    check(
      "webhook_subscription_previous_secret_has_rotation_time",
      sql`${table.previousSecret} IS NULL OR ${table.secretRotatedAt} IS NOT NULL`,
    ),
    check(
      "webhook_subscription_resource",
      sql`${table.resource} IN (${literalList(webhookResources)})`,
    ),
    check(
      "webhook_subscription_team_resource_has_team",
      sql`(${table.resource} = 'team') = (${table.teamId} IS NOT NULL)`,
    ),
    check(
      "webhook_subscription_agent_is_legacy",
      sql`${table.ownerKind} <> 'agent' OR ${table.resource} = 'legacy'`,
    ),
    foreignKey({
      name: "webhook_subscription_owner_kind",
      columns: [table.ownerId, table.ownerKind],
      foreignColumns: [actor.id, actor.kind],
    }),
    index("webhook_subscription_team")
      .on(table.teamId)
      .where(sql`${table.teamId} IS NOT NULL`),
    uniqueIndex("webhook_subscription_one_per_agent")
      .on(table.ownerId)
      .where(sql`${table.ownerKind} = 'agent'`),
  ],
);

export const webhookDelivery = pgTable(
  "webhook_delivery",
  {
    subscriptionId: uuid()
      .notNull()
      .references(() => webhookSubscription.id, { onDelete: "cascade" }),
    eventSeq: seq().notNull(),
    prevSeq: seq(),
    state: text().$type<DeliveryState>().notNull().default("pending"),
    attempt: smallint().notNull().default(0),
    nextAttemptAt: instant().notNull().defaultNow(),
    lastStatus: smallint(),
    lastError: text(),
  },
  (table) => [
    primaryKey({ columns: [table.subscriptionId, table.eventSeq] }),
    check(
      "webhook_delivery_state",
      sql`${table.state} IN (${literalList(DeliveryState.options)})`,
    ),
    index("webhook_delivery_due")
      .on(table.nextAttemptAt)
      .where(sql`${table.state} = 'pending'`),
  ],
);

export const chatIntegration = pgTable(
  "chat_integration",
  {
    id: uuidv7().primaryKey().$type<ChatIntegrationId>(),
    target: text().notNull().$type<ChatTarget>(),
    url: bytea().notNull(),
    urlHint: text().notNull(),
    projectId: uuid()
      .references((): AnyPgColumn => project.id, { onDelete: "cascade" })
      .$type<ProjectId>(),
    types: text().array().notNull().default(sql`'{}'`).$type<ChatEventType[]>(),
    userId: uuid()
      .references((): AnyPgColumn => appUser.actorId)
      .$type<ActorId>(),
    mentions: boolean(),
    createdById: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    disabledReason: text().$type<DisabledReason>(),
    fanoutSeq: seq().notNull(),
  },
  (table) => {
    const projectScope = sql`${table.projectId} IS NOT NULL AND ${table.userId} IS NULL AND ${table.mentions} IS NULL`;
    const userScope = sql`${table.projectId} IS NULL AND ${table.userId} IS NOT NULL AND ${table.mentions} IS NOT NULL AND ${table.types} = '{}'`;
    return [
      check(
        "chat_integration_target",
        sql`${table.target} IN (${literalList(ChatTarget.options)})`,
      ),
      check(
        "chat_integration_known_types",
        sql`${table.types} <@ ARRAY[${literalList(ChatEventType.options)}]::text[]`,
      ),
      check(
        "chat_integration_disabled_reason",
        sql`${table.disabledReason} IN (${literalList(DisabledReason.options)})`,
      ),
      check(
        "chat_integration_project_or_user_scope",
        sql`(${projectScope}) OR (${userScope})`,
      ),
      index("chat_integration_project")
        .on(table.projectId)
        .where(sql`${table.projectId} IS NOT NULL`),
      index("chat_integration_user")
        .on(table.userId)
        .where(sql`${table.userId} IS NOT NULL`),
    ];
  },
);

export const chatDelivery = pgTable(
  "chat_delivery",
  {
    integrationId: uuid()
      .notNull()
      .references(() => chatIntegration.id, { onDelete: "cascade" }),
    eventSeq: seq().notNull(),
    state: text().$type<DeliveryState>().notNull().default("pending"),
    attempt: smallint().notNull().default(0),
    nextAttemptAt: instant().notNull().defaultNow(),
    lastStatus: smallint(),
    lastError: text(),
  },
  (table) => [
    primaryKey({ columns: [table.integrationId, table.eventSeq] }),
    check(
      "chat_delivery_state",
      sql`${table.state} IN (${literalList(DeliveryState.options)})`,
    ),
    index("chat_delivery_due")
      .on(table.nextAttemptAt)
      .where(sql`${table.state} = 'pending'`),
  ],
);

export const chatPing = pgTable(
  "chat_ping",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    integrationId: uuid()
      .notNull()
      .references(() => chatIntegration.id, { onDelete: "cascade" }),
    state: text().$type<DeliveryState>().notNull().default("pending"),
    attempt: smallint().notNull().default(0),
    nextAttemptAt: instant().notNull().defaultNow(),
    lastStatus: smallint(),
    lastError: text(),
  },
  (table) => [
    check(
      "chat_ping_state",
      sql`${table.state} IN (${literalList(DeliveryState.options)})`,
    ),
    index("chat_ping_due")
      .on(table.nextAttemptAt)
      .where(sql`${table.state} = 'pending'`),
    index("chat_ping_integration").on(table.integrationId),
  ],
);

export const projectKey = pgTable(
  "project_key",
  {
    key: text().primaryKey(),
    projectId: uuid().notNull().$type<ProjectId>(),
  },
  (table) => [
    unique("project_key_held_by_project").on(table.key, table.projectId),
    index("project_key_project").on(table.projectId),
  ],
);

export type ProjectDeletionState =
  | "active"
  | "deleted"
  | "removing"
  | "removed";

export const project = pgTable(
  "project",
  {
    id: uuidv7().primaryKey().$type<ProjectId>(),
    key: text().notNull().unique(uniqueConstraint.projectKey),
    name: text().notNull(),
    description: text(),
    nextNumber: integer().notNull().default(1),
    mergedDefaultOnly: boolean().notNull().default(false),
    agentGuidance: text(),
    createdAt: instant().notNull().defaultNow(),
    visibility: text().notNull().default("private").$type<TeamVisibility>(),
    deletedAt: instant(),
    deletionDeadline: instant(),
    removalStartedAt: instant(),
    removalFinishedAt: instant(),
    deletionGeneration: integer().notNull().default(0),
    skipDeliveryThroughSeq: seq().notNull().default(0),
  },
  (table) => [
    check("project_key_format", matches(table.key, projectKeyPattern)),
    check(
      "project_visibility",
      sql`${table.visibility} IN (${literalList(TeamVisibility.options)})`,
    ),
    check("project_next_number_positive", sql`${table.nextNumber} >= 1`),
    check(
      "project_deletion_times",
      sql`(${table.deletedAt} IS NULL) = (${table.deletionDeadline} IS NULL)
        AND (${table.deletedAt} IS NULL OR ${table.deletionDeadline} > ${table.deletedAt})
        AND (${table.removalStartedAt} IS NULL OR ${table.deletedAt} IS NOT NULL)
        AND (${table.removalFinishedAt} IS NULL OR (
          ${table.removalStartedAt} IS NOT NULL
          AND ${table.removalFinishedAt} >= ${table.removalStartedAt}
        ))`,
    ),
    check(
      "project_deletion_counters",
      sql`${table.deletionGeneration} >= 0 AND ${table.skipDeliveryThroughSeq} >= 0`,
    ),
    index("project_pending_deletion_deadline")
      .on(table.deletionDeadline)
      .where(
        sql`${table.deletionDeadline} IS NOT NULL AND ${table.removalFinishedAt} IS NULL`,
      ),
    foreignKey({
      name: "project_current_key_reserved",
      columns: [table.key, table.id],
      foreignColumns: [projectKey.key, projectKey.projectId],
    }),
  ],
);

export function activeProject(): SQL {
  return isNull(project.deletedAt);
}

export const projectMember = pgTable(
  "project_member",
  {
    projectId: uuid()
      .notNull()
      .references(() => project.id)
      .$type<ProjectId>(),
    actorId: uuid()
      .notNull()
      .references(() => actor.id),
    role: text().notNull().default("member").$type<ProjectRole>(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.actorId] }),
    check(
      "project_member_role",
      sql`${table.role} IN (${literalList(ProjectRole.options)})`,
    ),
    index("project_member_actor").on(table.actorId),
  ],
);

export const statusType = pgEnum("status_type", StatusType.enum);

export const status = pgTable(
  "status",
  {
    id: uuidv7().primaryKey(),
    projectId: uuid()
      .notNull()
      .references(() => project.id)
      .$type<ProjectId>(),
    name: text().notNull(),
    type: statusType().notNull(),
    color: text().notNull(),
    position: integer().notNull(),
  },
  (table) => [
    unique("status_id_project").on(table.id, table.projectId),
    unique(uniqueConstraint.statusName).on(table.projectId, table.name),
    check("status_color_format", matches(table.color, colorPattern)),
    check("status_position_nonnegative", sql`${table.position} >= 0`),
  ],
);

export const teamPullRequestStatus = pgTable(
  "team_pull_request_status",
  {
    projectId: uuid()
      .notNull()
      .references(() => project.id)
      .$type<ProjectId>(),
    stage: text().notNull().$type<PullRequestStage>(),
    statusId: uuid().$type<StatusId>(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.stage] }),
    foreignKey({
      name: "team_pull_request_status_in_project",
      columns: [table.statusId, table.projectId],
      foreignColumns: [status.id, status.projectId],
    }).onDelete("cascade"),
  ],
);

export const labelGroup = pgTable(
  "label_group",
  {
    id: uuidv7().primaryKey(),
    projectId: uuid()
      .references(() => project.id)
      .$type<ProjectId>(),
    name: text().notNull(),
  },
  (table) => [
    unique(uniqueConstraint.labelGroupName)
      .on(table.projectId, table.name)
      .nullsNotDistinct(),
  ],
);

export const label = pgTable(
  "label",
  {
    id: uuidv7().primaryKey(),
    groupId: uuid().references(() => labelGroup.id),
    projectId: uuid()
      .references(() => project.id)
      .$type<ProjectId>(),
    name: text().notNull(),
    color: text().notNull(),
  },
  (table) => [
    unique(uniqueConstraint.labelName)
      .on(table.projectId, table.name)
      .nullsNotDistinct(),
    check("label_color_format", matches(table.color, colorPattern)),
    index("label_by_group").on(table.groupId),
  ],
);

export const taskAlias = pgTable(
  "task_alias",
  {
    projectId: uuid()
      .notNull()
      .references(() => project.id)
      .$type<ProjectId>(),
    number: integer().notNull(),
    taskId: uuid().notNull().$type<TaskId>(),
  },
  (table) => [
    primaryKey({
      name: "task_alias_number_held_once",
      columns: [table.projectId, table.number],
    }),
    unique("task_alias_task_place").on(
      table.taskId,
      table.projectId,
      table.number,
    ),
    check("task_alias_number_positive", sql`${table.number} >= 1`),
  ],
);

export const outcomeTeam = pgTable(
  "outcome_team",
  {
    outcomeId: uuid()
      .notNull()
      .references((): AnyPgColumn => outcome.id)
      .$type<OutcomeId>(),
    teamId: uuid()
      .notNull()
      .references(() => project.id)
      .$type<ProjectId>(),
    addedAt: instant().notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.outcomeId, table.teamId] }),
    index("outcome_team_team").on(table.teamId, table.outcomeId),
  ],
);

export const outcome = pgTable(
  "outcome",
  {
    id: uuid().primaryKey().$type<OutcomeId>(),
    name: text().notNull(),
    description: text().notNull().default(""),
    state: text().notNull().default("backlog").$type<OutcomeState>(),
    leadTeamId: uuid().notNull().$type<ProjectId>(),
    leadId: uuid()
      .references(() => actor.id)
      .$type<ActorId>(),
    startOn: date({ mode: "string" }),
    targetOn: date({ mode: "string" }),
    archivedAt: instant(),
    version: integer().notNull().default(1),
    createdAt: instant().notNull().defaultNow(),
    updatedAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check(
      "outcome_name_length",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 255`,
    ),
    check(
      "outcome_state",
      sql`${table.state} IN (${literalList(OutcomeState.options)})`,
    ),
    check("outcome_dates", sql`${table.targetOn} >= ${table.startOn}`),
    foreignKey({
      name: "outcome_lead_team_takes_part",
      columns: [table.id, table.leadTeamId],
      foreignColumns: [outcomeTeam.outcomeId, outcomeTeam.teamId],
    }),
  ],
);

export const outcomeUpdate = pgTable(
  "outcome_update",
  {
    id: uuidv7().primaryKey().$type<OutcomeUpdateId>(),
    outcomeId: uuid()
      .notNull()
      .references(() => outcome.id, { onDelete: "cascade" })
      .$type<OutcomeId>(),
    authorId: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    health: text().notNull().$type<OutcomeHealth>(),
    body: text().notNull(),
    createdAt: instant().notNull().default(sql`clock_timestamp()`),
    version: integer().notNull().default(1),
    editedAt: instant(),
    deletedAt: instant(),
  },
  (table) => [
    check(
      "outcome_update_health",
      sql`${table.health} IN (${literalList(OutcomeHealth.options)})`,
    ),
    check(
      "outcome_update_body",
      sql`length(btrim(${table.body}, E' \\t\\r\\n')) > 0`,
    ),
    index("outcome_update_latest").on(
      table.outcomeId,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
  ],
);

export const outcomeNotice = pgTable(
  "outcome_notice",
  {
    id: uuidv7().primaryKey().$type<OutcomeNoticeId>(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId)
      .$type<ActorId>(),
    outcomeUpdateId: uuid()
      .notNull()
      .references(() => outcomeUpdate.id, { onDelete: "cascade" })
      .$type<OutcomeUpdateId>(),
    kind: text().notNull().$type<OutcomeNoticeKind>(),
    createdAt: instant().notNull().default(sql`clock_timestamp()`),
    readAt: instant(),
    archivedAt: instant(),
  },
  (t) => [
    unique("outcome_notice_user_update").on(t.userId, t.outcomeUpdateId),
    check(
      "outcome_notice_kind",
      sql`${t.kind} IN (${literalList(OutcomeNoticeKind.options)})`,
    ),
    index("outcome_notice_user_active")
      .on(t.userId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.archivedAt} IS NULL`),
    index("outcome_notice_update").on(t.outcomeUpdateId),
  ],
);

export const task = pgTable(
  "task",
  {
    id: uuidv7().primaryKey().$type<TaskId>(),
    outcomeId: uuid().$type<OutcomeId>(),
    projectId: uuid()
      .notNull()
      .references(() => project.id)
      .$type<ProjectId>(),
    number: integer().notNull(),
    manualKey: numeric({ precision: 28, scale: 0 }),
    title: text().notNull(),
    description: text().notNull().default(""),
    searchText: text()
      .notNull()
      .generatedAlwaysAs(
        sql`CASE WHEN normalize(title || ' ' || description, NFKC) = title || ' ' || description THEN lower((title || ' ' || description) collate pg_c_utf8) ELSE lower((title || ' ' || description) collate pg_c_utf8) || chr(10) || lower(normalize(title || ' ' || description, NFKC) collate pg_c_utf8) END`,
      ),
    statusId: uuid().notNull().$type<StatusId>(),
    priority: smallint().notNull().default(0),
    assigneeId: uuid()
      .references(() => actor.id)
      .$type<ActorId>(),
    delegateId: uuid()
      .references(() => actor.id)
      .$type<ActorId>(),
    holderId: uuid()
      .$type<ActorId>()
      .generatedAlwaysAs(sql`coalesce(delegate_id, assignee_id)`),
    creatorId: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    parentId: uuid()
      .references((): AnyPgColumn => task.id)
      .$type<TaskId>(),
    dueOn: date({ mode: "string" }),
    version: integer().notNull().default(1),
    createdAt: instant().notNull().defaultNow(),
    updatedAt: instant().notNull().defaultNow(),
    completedAt: instant(),
    canceledAt: instant(),
    archivedAt: instant(),
    pullRequestStage: text().$type<PullRequestStage>(),
    statusSince: instant().notNull().default(sql`date_trunc('ms', now())`),
    holderSince: instant(),
    awaitsHolder: boolean().notNull().default(false),
  },
  (table) => [
    foreignKey({
      name: "task_outcome_team",
      columns: [table.outcomeId, table.projectId],
      foreignColumns: [outcomeTeam.outcomeId, outcomeTeam.teamId],
    }),
    index("task_outcome")
      .on(table.outcomeId, table.projectId)
      .where(sql`${table.outcomeId} IS NOT NULL`),
    index("task_project_id").on(table.projectId, table.id),
    index("task_status_priority")
      .on(
        table.statusId,
        sql`(CASE WHEN priority = 0 THEN 5 ELSE priority END)`,
        table.id,
      )
      .where(sql`${table.archivedAt} IS NULL`),
    unique("task_project_number").on(table.projectId, table.number),
    uniqueIndex("task_manual_order").on(
      table.projectId,
      sql`coalesce(manual_key, number::numeric * 1000000000000000000)`,
    ),
    foreignKey({
      name: "task_place_in_alias",
      columns: [table.id, table.projectId, table.number],
      foreignColumns: [taskAlias.taskId, taskAlias.projectId, taskAlias.number],
    }),
    foreignKey({
      name: "task_status_in_project",
      columns: [table.statusId, table.projectId],
      foreignColumns: [status.id, status.projectId],
    }),
    check(
      "task_delegate_is_not_assignee",
      sql`${table.delegateId} <> ${table.assigneeId}`,
    ),
    check("task_title_length", sql`length(${table.title}) BETWEEN 1 AND 500`),
    check("task_priority_range", sql`${table.priority} BETWEEN 0 AND 4`),
    check("task_number_positive", sql`${table.number} >= 1`),
    check("task_version_positive", sql`${table.version} >= 1`),
    check("task_parent_is_not_self", sql`${table.parentId} <> ${table.id}`),
    index("task_holder")
      .on(table.holderId)
      .where(sql`${table.holderId} IS NOT NULL`),
    index("task_delegate")
      .on(table.delegateId)
      .where(sql`${table.delegateId} IS NOT NULL`),
    index("task_parent")
      .on(table.parentId)
      .where(sql`${table.parentId} IS NOT NULL`),
    index("task_creator").on(table.creatorId),
    index("task_assignee")
      .on(table.assigneeId)
      .where(sql`${table.assigneeId} IS NOT NULL`),
    index("task_search_words").using(
      "gin",
      sql`to_tsvector('simple', ${table.title} || ' ' || ${table.description})`,
    ),
  ],
);

export const taskDuplicate = pgTable(
  "task_duplicate",
  {
    sourceId: uuid()
      .primaryKey()
      .references(() => task.id, { onDelete: "cascade" })
      .$type<TaskId>(),
    targetId: uuid()
      .notNull()
      .references(() => task.id, { onDelete: "cascade" })
      .$type<TaskId>(),
    previousStatusId: uuid().$type<StatusId>(),
  },
  (table) => [
    check(
      "task_duplicate_distinct",
      sql`${table.sourceId} <> ${table.targetId}`,
    ),
    index("task_duplicate_target").on(table.targetId),
  ],
);

export const taskRelation = pgTable(
  "task_relation",
  {
    taskA: uuid()
      .notNull()
      .references(() => task.id, { onDelete: "cascade" })
      .$type<TaskId>(),
    taskB: uuid()
      .notNull()
      .references(() => task.id, { onDelete: "cascade" })
      .$type<TaskId>(),
    createdById: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.taskA, table.taskB] }),
    check("task_relation_ordered", sql`${table.taskA} < ${table.taskB}`),
    index("task_relation_task_b").on(table.taskB),
  ],
);

export const dependency = pgTable(
  "dependency",
  {
    id: uuidv7().notNull().unique("dependency_id").$type<DependencyId>(),
    blockerId: uuid()
      .notNull()
      .references(() => task.id)
      .$type<TaskId>(),
    blockedId: uuid()
      .notNull()
      .references(() => task.id)
      .$type<TaskId>(),
    createdById: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.blockerId, table.blockedId] }),
    check(
      "dependency_not_on_itself",
      sql`${table.blockerId} <> ${table.blockedId}`,
    ),
    index("dependency_blocked").on(table.blockedId),
  ],
);

type CheckValue = PullRequestDetails["checks"] | "unknown";

export const pullRequest = pgTable(
  "pull_request",
  {
    id: uuidv7().primaryKey(),
    owner: text().notNull(),
    name: text().notNull(),
    number: integer().notNull(),
    createdAt: instant().notNull().defaultNow(),
    githubRepositoryId: bigint({ mode: "number" }),
    title: text(),
    headSha: text(),
    state: text().$type<PullRequestDetails["state"]>(),
    mergedIntoDefault: boolean(),
    draft: boolean(),
    reviewRequested: boolean(),
    reviewDecision: text().$type<"none" | "approved" | "changesRequested">(),
    checkRuns: text().$type<CheckValue>(),
    commitStatus: text().$type<CheckValue>(),
    etags: jsonb().$type<Record<string, string>>().notNull().default({}),
    closedAt: instant(),
    readAt: instant(),
    nextReadAt: instant().defaultNow(),
    claimedUntil: instant(),
    readsWanted: integer().notNull().default(0),
    readsDone: integer().notNull().default(0),
  },
  (table) => [
    unique("pull_request_address").on(table.owner, table.name, table.number),
    check(
      "pull_request_lower_case",
      sql`${table.owner} = lower(${table.owner}) AND ${table.name} = lower(${table.name})`,
    ),
  ],
);

export const taskPullRequest = pgTable(
  "task_pull_request",
  {
    taskId: uuid()
      .notNull()
      .references(() => task.id)
      .$type<TaskId>(),
    pullRequestId: uuid()
      .notNull()
      .references(() => pullRequest.id),
    title: text(),
    createdBy: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    createdAt: instant().notNull(),
    kind: text().$type<PullRequestLinkKind>(),
  },
  (table) => [
    primaryKey({ columns: [table.taskId, table.pullRequestId] }),
    check(
      "task_pull_request_title_length",
      sql`char_length(${table.title}) BETWEEN 1 AND 256`,
    ),
    index("task_pull_request_pull_request").on(table.pullRequestId),
  ],
);

export const removedPullRequest = pgTable(
  "removed_pull_request",
  {
    taskId: uuid()
      .notNull()
      .references(() => task.id)
      .$type<TaskId>(),
    pullRequestId: uuid()
      .notNull()
      .references(() => pullRequest.id),
    githubRepositoryId: bigint({ mode: "number" }),
  },
  (table) => [
    unique("removed_pull_request_once")
      .on(table.taskId, table.pullRequestId, table.githubRepositoryId)
      .nullsNotDistinct(),
  ],
);

export const taskLabel = pgTable(
  "task_label",
  {
    taskId: uuid()
      .notNull()
      .references(() => task.id)
      .$type<TaskId>(),
    labelId: uuid()
      .notNull()
      .references(() => label.id)
      .$type<LabelId>(),
    groupId: uuid()
      .references(() => labelGroup.id)
      .$type<LabelGroupId>(),
  },
  (table) => [
    primaryKey({ columns: [table.taskId, table.labelId] }),
    unique("task_label_one_per_group").on(table.taskId, table.groupId),
    index("task_label_group")
      .on(table.groupId)
      .where(sql`${table.groupId} IS NOT NULL`),
    index("task_label_label").on(table.labelId),
  ],
);

export const initiativeOutcome = pgTable(
  "initiative_outcome",
  {
    initiativeId: uuid()
      .notNull()
      .references((): AnyPgColumn => initiative.id, { onDelete: "cascade" }),
    outcomeId: uuid()
      .notNull()
      .references(() => outcome.id, { onDelete: "cascade" })
      .$type<OutcomeId>(),
    linked: boolean().notNull().default(true),
    version: integer().notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.initiativeId, t.outcomeId] }),
    unique("initiative_outcome_link").on(t.initiativeId, t.outcomeId, t.linked),
    index("initiative_outcome_reverse").on(t.outcomeId, t.initiativeId),
    check("initiative_outcome_version", sql`${t.version} >= 1`),
  ],
);

export const initiative = pgTable(
  "initiative",
  {
    id: uuidv7().primaryKey(),
    homeOutcomeId: uuid()
      .notNull()
      .references(() => outcome.id, { onDelete: "cascade" })
      .$type<OutcomeId>(),
    homeLinked: boolean().generatedAlwaysAs(sql`true`),
    name: text().notNull(),
    goal: text().notNull(),
    ownerId: uuid().notNull().$type<ActorId>(),
    ownerKind: actorKind().notNull().$type<"human" | "agent">(),
    targetOn: date({ mode: "string" }).notNull(),
    version: integer().notNull().default(1),
    withdrawn: boolean().notNull().default(false),
  },
  (t) => [
    index("initiative_home").on(t.homeOutcomeId, t.id),
    foreignKey({
      name: "initiative_home_linked",
      columns: [t.id, t.homeOutcomeId, t.homeLinked],
      foreignColumns: [
        initiativeOutcome.initiativeId,
        initiativeOutcome.outcomeId,
        initiativeOutcome.linked,
      ],
    }),
    foreignKey({
      name: "initiative_owner",
      columns: [t.ownerId, t.ownerKind],
      foreignColumns: [actor.id, actor.kind],
    }),
    check("initiative_owner_kind", sql`${t.ownerKind} IN ('human', 'agent')`),
    check("initiative_name", sql`${t.name} ~ '[^[:space:]]'`),
    check("initiative_goal", sql`${t.goal} ~ '[^[:space:]]'`),
    check("initiative_version", sql`${t.version} >= 1`),
  ],
);

export const milestone = pgTable(
  "milestone",
  {
    id: uuidv7().primaryKey(),
    outcomeId: uuid()
      .notNull()
      .references(() => outcome.id, { onDelete: "cascade" })
      .$type<OutcomeId>(),
    name: text().notNull(),
    targetOn: date({ mode: "string" }).notNull(),
    version: integer().notNull().default(1),
  },
  (t) => [
    unique("milestone_outcome").on(t.outcomeId, t.id),
    check("milestone_name", sql`${t.name} ~ '[^[:space:]]'`),
    check("milestone_version", sql`${t.version} >= 1`),
  ],
);

export const requiredTask = pgTable(
  "required_task",
  {
    id: uuidv7().primaryKey(),
    initiativeId: uuid().references(() => initiative.id, {
      onDelete: "cascade",
    }),
    milestoneId: uuid(),
    outcomeId: uuid().$type<OutcomeId>(),
    taskId: uuid()
      .notNull()
      .references(() => task.id, { onDelete: "cascade" })
      .$type<TaskId>(),
    origin: text().notNull().$type<"initial" | "added">(),
    included: boolean().notNull().default(true),
    version: integer().notNull().default(1),
    lastTeamId: uuid().$type<ProjectId>(),
    lastOutcomeId: uuid().$type<OutcomeId>(),
  },
  (t) => [
    check(
      "required_task_parent",
      sql`num_nonnulls(${t.initiativeId}, ${t.milestoneId}) = 1
        AND (${t.milestoneId} IS NULL) = (${t.outcomeId} IS NULL)`,
    ),
    check(
      "required_task_placement",
      sql`(${t.lastTeamId} IS NULL) = (${t.lastOutcomeId} IS NULL)`,
    ),
    foreignKey({
      name: "required_task_milestone",
      columns: [t.outcomeId, t.milestoneId],
      foreignColumns: [milestone.outcomeId, milestone.id],
    }).onDelete("cascade"),
    uniqueIndex("required_task_initiative_task")
      .on(t.initiativeId, t.taskId)
      .where(sql`${t.initiativeId} IS NOT NULL`),
    uniqueIndex("required_task_milestone_task")
      .on(t.milestoneId, t.taskId)
      .where(sql`${t.milestoneId} IS NOT NULL`),
    uniqueIndex("required_task_included_milestone")
      .on(t.outcomeId, t.taskId)
      .where(sql`${t.milestoneId} IS NOT NULL AND ${t.included}`),
    index("required_task_task").on(t.taskId),
    check("required_task_origin", sql`${t.origin} IN ('initial', 'added')`),
    check("required_task_version", sql`${t.version} >= 1`),
  ],
);

export const scopeDecision = pgTable(
  "scope_decision",
  {
    requiredTaskId: uuid()
      .notNull()
      .references(() => requiredTask.id, { onDelete: "cascade" }),
    version: integer().notNull(),
    action: text().notNull().$type<"initial" | "add" | "exclude" | "restore">(),
    actorId: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    createdAt: instant().notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.requiredTaskId, t.version] }),
    check(
      "scope_decision_action",
      sql`(${t.version} = 1 AND ${t.action} IN ('initial', 'add'))
        OR (${t.version} > 1 AND ${t.action} IN ('exclude', 'restore'))`,
    ),
  ],
);

export const outcomeDecision = pgTable(
  "outcome_decision",
  {
    outcomeId: uuid()
      .notNull()
      .references(() => outcome.id, { onDelete: "cascade" })
      .$type<OutcomeId>(),
    itemId: uuid().notNull(),
    version: integer().notNull().$type<1 | 2>(),
    predecessor: integer().generatedAlwaysAs(sql`nullif(version - 1, 0)`),
    body: text().notNull(),
    actorId: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    createdAt: instant().notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.outcomeId, t.itemId, t.version] }),
    foreignKey({
      name: "outcome_decision_predecessor",
      columns: [t.outcomeId, t.itemId, t.predecessor],
      foreignColumns: [t.outcomeId, t.itemId, t.version],
    }),
    check("outcome_decision_version", sql`${t.version} IN (1, 2)`),
    check("outcome_decision_body", sql`${t.body} ~ '[^[:space:]]'`),
  ],
);

export const taskChange = pgTable(
  "task_change",
  {
    id: uuidv7().primaryKey().$type<TaskChangeId>(),
    taskId: uuid()
      .notNull()
      .references(() => task.id)
      .$type<TaskId>(),
    actorId: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    changes: jsonb().notNull().$type<TaskChanges>(),
    relay: boolean()
      .notNull()
      .generatedAlwaysAs(sql`changes ? 'assigneeId' OR changes ? 'delegateId'`),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    unique("task_change_id_task").on(table.id, table.taskId),
    check(
      "task_change_not_empty",
      sql`jsonb_typeof(${table.changes}) = 'object' AND ${table.changes} <> '{}'::jsonb`,
    ),
    index("task_change_task").on(table.taskId, table.id),
    index("task_change_relay")
      .on(table.taskId, table.id)
      .where(sql`${table.relay}`),
    index("task_change_activity_order").on(table.createdAt, table.id),
    index("task_change_actor").on(table.actorId, table.createdAt),
  ],
);

export const commentType = pgEnum("comment_type", CommentType.enum);

export const comment = pgTable(
  "comment",
  {
    id: uuidv7().primaryKey().$type<CommentId>(),
    taskId: uuid()
      .notNull()
      .references(() => task.id)
      .$type<TaskId>(),
    authorId: uuid().notNull().$type<ActorId>(),
    authorKind: actorKind().notNull(),
    type: commentType().notNull(),
    changeId: uuid().unique("comment_change_unique").$type<TaskChangeId>(),
    parentId: uuid().$type<CommentId>(),
    body: text().notNull(),
    createdAt: instant().notNull().defaultNow(),
    editedAt: instant(),
    deletedAt: instant(),
    resolvedById: uuid()
      .references(() => actor.id)
      .$type<ActorId>(),
    resolvedAt: instant(),
  },
  (table) => [
    unique("comment_id_task").on(table.id, table.taskId),
    foreignKey({
      name: "comment_author",
      columns: [table.authorId, table.authorKind],
      foreignColumns: [actor.id, actor.kind],
    }),
    foreignKey({
      name: "comment_change_same_task",
      columns: [table.changeId, table.taskId],
      foreignColumns: [taskChange.id, taskChange.taskId],
    }),
    foreignKey({
      name: "comment_parent_same_task",
      columns: [table.parentId, table.taskId],
      foreignColumns: [table.id, table.taskId],
    }),
    check(
      "comment_handoff_has_change",
      sql`(${table.type} = 'handoff') = (${table.changeId} IS NOT NULL)`,
    ),
    check(
      "comment_agent_progress_by_agent",
      sql`${table.type} <> 'agent_progress' OR ${table.authorKind} = 'agent'`,
    ),
    check("comment_body_not_empty", sql`length(${table.body}) > 0`),
    check(
      "comment_resolved_root_only",
      sql`(${table.resolvedAt} IS NULL) = (${table.resolvedById} IS NULL) AND (${table.resolvedAt} IS NULL OR (${table.type} <> 'handoff' AND ${table.parentId} IS NULL AND ${table.deletedAt} IS NULL))`,
    ),
    index("comment_parent")
      .on(table.parentId, table.taskId)
      .where(sql`${table.parentId} IS NOT NULL`),
    index("comment_task").on(table.taskId, table.id),
    index("comment_activity_order").on(table.createdAt, table.id),
    index("comment_author").on(table.authorId, table.createdAt),
    index("comment_search_grams")
      .using("gin", sql`resolay_search_grams(${table.body})`)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.type} <> 'agent_progress'`,
      ),
    index("comment_search_words")
      .using("gin", sql`to_tsvector('simple', ${table.body})`)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.type} <> 'agent_progress'`,
      ),
  ],
);

export const reaction = pgTable(
  "reaction",
  {
    id: uuidv7().primaryKey(),
    commentId: uuid()
      .references(() => comment.id, { onDelete: "cascade" })
      .$type<CommentId>(),
    outcomeUpdateId: uuid()
      .references(() => outcomeUpdate.id, { onDelete: "cascade" })
      .$type<OutcomeUpdateId>(),
    actorId: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    emoji: text().notNull().$type<ReactionEmoji>(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check(
      "reaction_emoji",
      sql`${table.emoji} IN ('👍', '👀', '✅', '❤️', '🎉', '🚀')`,
    ),
    check(
      "reaction_target",
      sql`(${table.commentId} IS NOT NULL) <> (${table.outcomeUpdateId} IS NOT NULL)`,
    ),
    uniqueIndex("reaction_comment_actor_emoji")
      .on(table.commentId, table.actorId, table.emoji)
      .where(sql`${table.commentId} IS NOT NULL`),
    uniqueIndex("reaction_outcome_update_actor_emoji")
      .on(table.outcomeUpdateId, table.actorId, table.emoji)
      .where(sql`${table.outcomeUpdateId} IS NOT NULL`),
  ],
);

export const replayWindow = sql`now() - interval '24 hours'`;

export const idempotencyKey = pgTable(
  "idempotency_key",
  {
    actorId: uuid().notNull(),
    key: text().notNull(),
    fingerprint: bytea().notNull(),
    responseStatus: smallint().notNull(),
    responseBody: jsonb().$type<unknown>(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.actorId, table.key] })],
);

export const taskSubscriber = pgTable(
  "task_subscriber",
  {
    taskId: uuid()
      .notNull()
      .references(() => task.id, { onDelete: "cascade" })
      .$type<TaskId>(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId)
      .$type<ActorId>(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.taskId, table.userId] }),
    index("task_subscriber_user").on(table.userId),
  ],
);

export const notification = pgTable(
  "notification",
  {
    id: uuidv7().primaryKey().$type<NotificationId>(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId)
      .$type<ActorId>(),
    eventSeq: seq().notNull(),
    type: text().notNull().$type<NotificationType>(),
    taskId: uuid()
      .notNull()
      .references(() => task.id, { onDelete: "cascade" })
      .$type<TaskId>(),
    commentId: uuid()
      .references(() => comment.id)
      .$type<CommentId>(),
    actorId: uuid()
      .references(() => actor.id)
      .$type<ActorId>(),
    pullRequestUrl: text(),
    pullRequestHeadSha: text(),
    createdAt: instant().notNull(),
    readAt: instant(),
    snoozedUntilAt: instant(),
    archivedAt: instant(),
    emailedAt: instant(),
    emailSkippedAt: instant(),
  },
  (table) => [
    unique("notification_user_event").on(table.userId, table.eventSeq),
    check(
      "notification_type",
      sql`${table.type} IN (${literalList(NotificationType.options)})`,
    ),
    index("notification_task").on(table.taskId),
    index("notification_comment")
      .on(table.commentId)
      .where(sql`${table.commentId} IS NOT NULL`),
    index("notification_group")
      .on(table.userId, table.taskId, table.eventSeq)
      .where(sql`${table.archivedAt} IS NULL`),
    index("notification_unemailed")
      .on(table.userId, table.createdAt)
      .where(
        sql`${table.readAt} IS NULL AND ${table.emailedAt} IS NULL AND ${table.emailSkippedAt} IS NULL AND ${table.archivedAt} IS NULL`,
      ),
    index("notification_pr_checks_failed")
      .on(table.userId, table.taskId, table.pullRequestUrl)
      .where(sql`${table.type} = 'pullRequestChecksFailed'`),
  ],
);

export const notificationFanout = pgTable(
  "notification_fanout",
  {
    id: boolean().primaryKey().default(true),
    fanoutSeq: seq().notNull(),
  },
  (table) => [check("notification_fanout_singleton", sql`${table.id}`)],
);

export const notificationSettings = pgTable("notification_settings", {
  userId: uuid()
    .primaryKey()
    .references(() => appUser.actorId)
    .$type<ActorId>(),
  categoryPreferences: jsonb()
    .notNull()
    .$type<NotificationSettings["notificationCategoryPreferences"]>(),
  channelPreferences: jsonb()
    .notNull()
    .$type<NotificationSettings["notificationChannelPreferences"]>(),
});

export const viewPreferences = pgTable(
  "view_preferences",
  {
    id: uuidv7().primaryKey().$type<ViewPreferencesId>(),
    type: text().notNull().$type<ViewPreferencesType>(),
    viewType: text().notNull().$type<ViewType>(),
    projectId: uuid()
      .references(() => project.id)
      .$type<ProjectId>(),
    userId: uuid()
      .references(() => appUser.actorId)
      .$type<ActorId>(),
    preferences: jsonb().notNull().default({}).$type<unknown>(),
    createdAt: instant().notNull().defaultNow(),
    updatedAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check(
      "view_preferences_type",
      sql`${table.type} IN (${literalList(ViewPreferencesType.options)})`,
    ),
    check(
      "view_preferences_view_type",
      sql`${table.viewType} IN (${literalList(ViewType.options)})`,
    ),
    check(
      "view_preferences_owner",
      sql`(${table.type} = 'user') = (${table.userId} IS NOT NULL)`,
    ),
    check(
      "view_preferences_project",
      sql`(${table.viewType} IN (${literalList(TeamViewType.options)})) = (${table.projectId} IS NOT NULL)`,
    ),
    unique("view_preferences_scope")
      .on(table.type, table.viewType, table.projectId, table.userId)
      .nullsNotDistinct(),
    index("view_preferences_project_id")
      .on(table.projectId)
      .where(sql`${table.projectId} IS NOT NULL`),
    index("view_preferences_user").on(table.userId),
  ],
);

export const template = pgTable(
  "task_template",
  {
    id: uuidv7().primaryKey().$type<TaskTemplate["id"]>(),
    teamId: uuid()
      .notNull()
      .references(() => project.id)
      .$type<ProjectId>(),
    name: text().notNull(),
    title: text().notNull(),
    description: text().notNull(),
    version: integer().notNull().default(1),
  },
  (t) => [unique(uniqueConstraint.templateName).on(t.teamId, t.name)],
);

export const savedView = pgTable(
  "saved_view",
  {
    id: uuidv7().primaryKey().$type<ViewId>(),
    projectId: uuid()
      .references(() => project.id)
      .$type<ProjectId>(),
    ownerId: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
    name: text().notNull(),
    shared: boolean().notNull(),
    viewType: text().notNull().$type<TeamViewType>(),
    filter: jsonb().notNull().$type<ViewCondition[]>(),
    display: jsonb().notNull().$type<ViewDisplay | WorkspaceView["display"]>(),
    timeZone: text().notNull(),
    version: integer().notNull().default(1),
    createdAt: instant().notNull().defaultNow(),
    updatedAt: instant().notNull().defaultNow(),
    updatedBy: uuid()
      .notNull()
      .references(() => actor.id)
      .$type<ActorId>(),
  },
  (table) => [
    check(
      "saved_view_name_length",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 80`,
    ),
    check(
      "saved_view_view_type",
      sql`${table.viewType} IN (${literalList(TeamViewType.options)})`,
    ),
    check(
      "saved_view_workspace_type",
      sql`${table.projectId} IS NOT NULL OR ${table.viewType} = 'allTasks'`,
    ),
    index("saved_view_project").on(table.projectId),
    index("saved_view_owner").on(table.ownerId),
  ],
);

export const viewDisplay = pgTable(
  "view_display",
  {
    viewId: uuid()
      .notNull()
      .references(() => savedView.id, { onDelete: "cascade" })
      .$type<ViewId>(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId, { onDelete: "cascade" })
      .$type<ActorId>(),
    preferences: jsonb()
      .notNull()
      .$type<ViewDisplay | WorkspaceView["display"]>(),
  },
  (table) => [
    primaryKey({ columns: [table.viewId, table.userId] }),
    index("view_display_user").on(table.userId),
  ],
);

export const favorite = pgTable(
  "favorite",
  {
    id: uuidv7().primaryKey().$type<FavoriteId>(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId, { onDelete: "cascade" }),
    teamId: uuid().references(() => project.id, { onDelete: "cascade" }),
    viewId: uuid().references(() => savedView.id, { onDelete: "cascade" }),
    outcomeId: uuid().references(() => outcome.id, { onDelete: "cascade" }),
    taskId: uuid().references(() => task.id, { onDelete: "cascade" }),
    position: integer().notNull(),
  },
  (table) => [
    check(
      "favorite_one_target",
      sql`num_nonnulls(${table.teamId}, ${table.viewId}, ${table.outcomeId}, ${table.taskId}) = 1`,
    ),
    unique("favorite_once")
      .on(
        table.userId,
        table.teamId,
        table.viewId,
        table.outcomeId,
        table.taskId,
      )
      .nullsNotDistinct(),
    index("favorite_team")
      .on(table.teamId)
      .where(sql`${table.teamId} IS NOT NULL`),
    index("favorite_task")
      .on(table.taskId)
      .where(sql`${table.taskId} IS NOT NULL`),
    index("favorite_view").on(table.viewId),
  ],
);

export const notificationEmail = pgTable(
  "notification_email",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId)
      .$type<ActorId>(),
    notificationIds: uuid().array().notNull().$type<NotificationId[]>(),
    state: text().$type<DeliveryState>().notNull().default("pending"),
    attempt: smallint().notNull().default(0),
    nextAttemptAt: instant().notNull().defaultNow(),
    lastStatus: smallint(),
    lastError: text(),
  },
  (table) => [
    check(
      "notification_email_state",
      sql`${table.state} IN (${literalList(DeliveryState.options)})`,
    ),
    index("notification_email_due")
      .on(table.nextAttemptAt)
      .where(sql`${table.state} = 'pending'`),
  ],
);

export const instanceEmail = pgTable(
  "instance_email",
  {
    id: boolean().primaryKey().default(true),
    configured: boolean().notNull(),
  },
  (table) => [check("instance_email_singleton", sql`${table.id}`)],
);

export const pushVapid = pgTable(
  "push_vapid",
  {
    id: boolean().primaryKey().default(true),
    publicKey: text().notNull(),
    privateKey: bytea().notNull(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [check("push_vapid_singleton", sql`${table.id}`)],
);

export const pushSubscription = pgTable(
  "push_subscription",
  {
    id: uuidv7().primaryKey().$type<PushSubscriptionId>(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId)
      .$type<ActorId>(),
    sessionIdHash: bytea()
      .notNull()
      .unique("push_subscription_session_id_hash_unique")
      .references(() => webSession.idHash, { onDelete: "cascade" }),
    channel: text().notNull().$type<PushChannel>(),
    endpoint: bytea().notNull(),
    endpointHash: bytea()
      .notNull()
      .unique("push_subscription_endpoint_hash_unique"),
    keys: bytea().notNull(),
    endpointHint: text().notNull(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check(
      "push_subscription_channel",
      sql`${table.channel} IN (${literalList(PushChannel.options)})`,
    ),
    index("push_subscription_user").on(table.userId),
  ],
);

export const pushDelivery = pgTable(
  "push_delivery",
  {
    subscriptionId: uuid()
      .notNull()
      .references(() => pushSubscription.id, { onDelete: "cascade" })
      .$type<PushSubscriptionId>(),
    eventSeq: seq().notNull(),
    notificationId: uuid()
      .notNull()
      .references(() => notification.id, { onDelete: "cascade" })
      .$type<NotificationId>(),
    state: text().$type<DeliveryState>().notNull().default("pending"),
    attempt: smallint().notNull().default(0),
    nextAttemptAt: instant().notNull().defaultNow(),
    lastStatus: smallint(),
    lastError: text(),
  },
  (table) => [
    primaryKey({ columns: [table.subscriptionId, table.eventSeq] }),
    check(
      "push_delivery_state",
      sql`${table.state} IN (${literalList(DeliveryState.options)})`,
    ),
    index("push_delivery_notification").on(table.notificationId),
    index("push_delivery_due")
      .on(table.nextAttemptAt)
      .where(sql`${table.state} = 'pending'`),
  ],
);

export const pushTest = pgTable(
  "push_test",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    subscriptionId: uuid()
      .notNull()
      .references(() => pushSubscription.id, { onDelete: "cascade" })
      .$type<PushSubscriptionId>(),
    state: text().$type<DeliveryState>().notNull().default("pending"),
    attempt: smallint().notNull().default(0),
    nextAttemptAt: instant().notNull().defaultNow(),
    lastStatus: smallint(),
    lastError: text(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check(
      "push_test_state",
      sql`${table.state} IN (${literalList(DeliveryState.options)})`,
    ),
    index("push_test_due")
      .on(table.nextAttemptAt)
      .where(sql`${table.state} = 'pending'`),
    index("push_test_subscription").on(table.subscriptionId),
  ],
);

export const pushTestRequest = pgTable(
  "push_test_request",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId)
      .$type<ActorId>(),
    requestedAt: instant().notNull().defaultNow(),
  },
  (table) => [
    index("push_test_request_user").on(table.userId, table.requestedAt),
  ],
);

export const githubApp = pgTable(
  "github_app",
  {
    id: smallint().primaryKey().default(1),
    appId: bigint({ mode: "number" }).notNull(),
    clientId: text().notNull(),
    slug: text().notNull(),
    accountId: bigint({ mode: "number" }).notNull(),
    account: text().notNull(),
    installationId: bigint({ mode: "number" }),
    privateKey: bytea().notNull(),
    webhookSecrets: bytea().notNull(),
    webhookSeenAt: instant(),
    listedAt: instant(),
  },
  (table) => [check("github_app_singleton", sql`${table.id} = 1`)],
);

export const githubRepository = pgTable(
  "github_repository",
  {
    githubId: bigint({ mode: "number" }).primaryKey(),
    app: smallint()
      .notNull()
      .default(1)
      .references(() => githubApp.id, { onDelete: "cascade" }),
    owner: text().notNull(),
    name: text().notNull(),
    private: boolean().notNull(),
    connectedAt: instant().notNull().defaultNow(),
    pullsReadUntil: instant().notNull().defaultNow(),
    pullsDueAt: instant().notNull().defaultNow(),
    pullsEtag: text(),
  },
  (table) => [
    check(
      "github_repository_lower_case",
      sql`${table.owner} = lower(${table.owner}) AND ${table.name} = lower(${table.name})`,
    ),
    index("github_repository_owner_name").on(table.owner, table.name),
  ],
);

export const rateLimitBucket = pgTable(
  "rate_limit_bucket",
  {
    key: text().primaryKey(),
    level: doublePrecision().notNull(),
    updatedAt: instant().notNull(),
  },
  (table) => [
    check("rate_limit_bucket_level_not_negative", sql`${table.level} >= 0`),
  ],
);
