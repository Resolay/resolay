import {
  colorPattern,
  DeliveryState,
  DisabledReason,
  type Email,
  type ProjectId,
  ProjectRole,
  projectKeyPattern,
  Scope,
  StatusType,
  type SubjectType,
  type WebhookFilter,
  WorkspaceRole,
} from "@resolay/schema";
import { type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  inet,
  integer,
  jsonb,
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

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

const instant = () => timestamp({ withTimezone: true, mode: "date" });

const uuidv7 = () => uuid().default(sql`uuidv7()`);

function literalList(values: readonly string[]): SQL {
  if (values.some((value) => !/^[a-z_:]+$/.test(value))) {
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
    role: text().notNull().$type<WorkspaceRole>(),
    passwordHash: text(),
    breakGlass: boolean().notNull().default(false),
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

export const webSession = pgTable(
  "web_session",
  {
    idHash: bytea().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => appUser.actorId),
    createdAt: instant().notNull().defaultNow(),
    expiresAt: instant().notNull(),
    ip: inet(),
    userAgent: text(),
  },
  (table) => [index("web_session_user").on(table.userId)],
);

export const apiToken = pgTable(
  "api_token",
  {
    id: uuidv7().primaryKey(),
    actorId: uuid()
      .notNull()
      .references(() => actor.id),
    name: text().notNull(),
    prefix: text().notNull(),
    hash: bytea().notNull().unique("api_token_hash_unique"),
    scopes: text().array().notNull().$type<Scope[]>(),
    createdAt: instant().notNull().defaultNow(),
    expiresAt: instant(),
    lastUsedAt: instant(),
    revokedAt: instant(),
  },
  (table) => [
    check(
      "api_token_known_scopes",
      sql`${table.scopes} <@ ARRAY[${literalList(Scope.options)}]::text[]`,
    ),
    index("api_token_actor").on(table.actorId),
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
  },
  (table) => [
    unique(uniqueConstraint.identitySubject).on(
      table.providerId,
      table.subject,
    ),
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

export type AuthAction =
  | "setup"
  | "login"
  | "logout"
  | "invite-accept"
  | "admin-create"
  | "reset-password"
  | "set-policy"
  | "transfer-break-glass"
  | "deactivate"
  | "user-update"
  | "sso-login"
  | "sso-link"
  | "sso-unlink"
  | "identity-provider-change";

export type AuthOutcome = "success" | "failure" | "denied";

export const authAudit = pgTable(
  "auth_audit",
  {
    id: uuidv7().primaryKey(),
    at: instant().notNull().defaultNow(),
    userId: uuid(),
    providerId: uuid(),
    action: text().notNull().$type<AuthAction>(),
    outcome: text().notNull().$type<AuthOutcome>(),
    ip: inet(),
    detail: jsonb().notNull().default({}).$type<Record<string, unknown>>(),
  },
  (table) => [index("auth_audit_action_at").on(table.action, table.at)],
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
  },
  (table) => [
    index("event_occurred_at").on(table.occurredAt),
    index("event_task")
      .on(table.taskId, table.seq)
      .where(sql`${table.taskId} IS NOT NULL`),
  ],
);

export const webhookSubscription = pgTable(
  "webhook_subscription",
  {
    id: uuidv7().primaryKey(),
    ownerId: uuid()
      .notNull()
      .references(() => actor.id),
    url: text().notNull(),
    description: text().notNull().default(""),
    filter: jsonb().notNull().$type<WebhookFilter>(),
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

export const project = pgTable(
  "project",
  {
    id: uuidv7().primaryKey().$type<ProjectId>(),
    key: text().notNull().unique(uniqueConstraint.projectKey),
    name: text().notNull(),
    nextNumber: integer().notNull().default(1),
    agentGuidance: text(),
    createdAt: instant().notNull().defaultNow(),
  },
  (table) => [
    check("project_key_format", matches(table.key, projectKeyPattern)),
    check("project_next_number_positive", sql`${table.nextNumber} >= 1`),
  ],
);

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
