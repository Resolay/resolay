import { z } from "@hono/zod-openapi";

export const problemCatalog = {
  validation: { status: 400, title: "Request validation failed" },
  "sso-flow-missing": {
    status: 400,
    title: "No single sign-on is in progress in this browser, or it expired",
  },
  "github-state-invalid": {
    status: 400,
    title: "The GitHub setup was started in another session, or it expired",
  },
  unauthenticated: { status: 401, title: "Authentication required" },
  "invalid-credentials": { status: 401, title: "Invalid email or password" },
  "totp-required": {
    status: 401,
    title: "Two-factor authentication code required",
  },
  "sso-failed": {
    status: 401,
    title: "The identity provider's answer was rejected",
  },
  forbidden: { status: 403, title: "Not allowed" },
  "agent-progress-agents-only": {
    status: 403,
    title: "Only agents post agent_progress comments",
  },
  "origin-mismatch": {
    status: 403,
    title: "Origin does not match the public URL",
  },
  "invalid-setup-token": { status: 403, title: "Invalid setup token" },
  "local-login-disabled": {
    status: 403,
    title: "Password sign-in is not available for this invite",
  },
  "break-glass-protected": {
    status: 403,
    title: "The break-glass admin can only be changed from the server CLI",
  },
  "scope-exceeds-caller": {
    status: 403,
    title: "A token cannot have scopes its creator lacks",
  },
  "session-required": {
    status: 403,
    title: "This needs a signed-in browser session, not a token",
  },
  "humans-only": { status: 403, title: "Only a person can do this" },
  "workspace-owner-required": {
    status: 403,
    title: "Only a workspace owner can do this",
  },
  "team-creation-restricted": {
    status: 403,
    title: "Only workspace admins can create teams",
  },
  "sso-denied": { status: 403, title: "Single sign-on refused" },
  "github-already-connected": {
    status: 409,
    title: "GitHub is already connected",
  },
  "oauth-registration-changed": {
    status: 409,
    title: "Dynamic client registration changed since the dialog opened",
  },
  "client-document-invalid": {
    status: 422,
    title: "The client's metadata document cannot be used",
  },
  "oauth-client-public": {
    status: 409,
    title: "A public client has no secret",
  },
  "client-not-allowed": {
    status: 403,
    title: "An admin has not allowed this OAuth client",
  },
  "not-found": { status: 404, title: "Not found" },
  "handle-taken": { status: 409, title: "Handle already in use" },
  "email-taken": { status: 409, title: "Email already in use" },
  "slug-taken": { status: 409, title: "Slug already in use" },
  "last-sign-in-method": {
    status: 409,
    title: "The account has no other way to sign in",
  },
  "totp-enabled": {
    status: 409,
    title: "Two-factor authentication is already on",
  },
  "identity-provider-in-use": {
    status: 409,
    title: "Linked identities depend on this identity provider",
  },
  "saml-metadata-changed": {
    status: 409,
    title: "SAML metadata changed",
  },
  "sign-in-lockout": {
    status: 409,
    title: "Members would have no way to sign in",
  },
  "outcome-team-has-tasks": {
    status: 409,
    title: "The team still has tasks in the project",
  },
  "team-not-in-outcome": {
    status: 422,
    title: "The team does not take part in the project",
  },
  "outcome-archived": { status: 422, title: "The project is archived" },
  "task-archived": { status: 422, title: "The task is archived" },
  "task-in-milestone": {
    status: 422,
    title: "A task is already in another milestone of the project",
  },
  "task-not-in-milestone": {
    status: 422,
    title: "The milestone to move the task from does not include it",
  },
  "initiative-withdrawn": {
    status: 422,
    title: "The initiative is withdrawn",
  },
  "home-outcome-linked": {
    status: 422,
    title: "The home project is always linked",
  },
  "commitment-settled": {
    status: 422,
    title: "The commitment is already settled",
  },
  "lead-team-required": {
    status: 422,
    title: "The lead team must take part in the project",
  },
  "team-changed": {
    status: 409,
    title: "Check the current team before continuing",
  },
  "team-not-empty": {
    status: 409,
    title: "Resolve project leads and cross-team task links first",
  },
  "project-key-taken": { status: 409, title: "Project key already in use" },
  "name-taken": { status: 409, title: "Name already in use here" },
  "idempotency-key-in-use": {
    status: 409,
    title: "A request with this Idempotency-Key is still running",
  },
  "invalid-duplicate": {
    status: 422,
    title: "Cannot change the duplicate link",
  },
  "task-tree-cycle": {
    status: 409,
    title: "A task cannot be its own ancestor",
  },
  "dependency-cycle": {
    status: 409,
    title: "The edge would close a cycle of blocks edges",
  },
  "comment-deleted": { status: 409, title: "The comment was deleted" },
  "vapid-key-changed": {
    status: 409,
    title: "The push subscription was made with a key that is not current",
  },
  "session-user-changed": {
    status: 409,
    title:
      "The session belongs to another person than Resolay-Expected-User names",
  },
  "labels-would-share-group": {
    status: 409,
    title: "The label would give a task two labels of one group",
  },
  "last-status-of-type": {
    status: 409,
    title: "A project keeps at least one status of each type but triage",
  },
  "too-many-favorites": {
    status: 409,
    title: "A person has at most 50 favorites. Remove one first.",
  },
  "events-pruned": {
    status: 410,
    title: "Retention already pruned the requested events",
  },
  "precondition-failed": {
    status: 412,
    title: "The task changed since the version in If-Match",
  },
  "body-too-large": { status: 413, title: "Request body too large" },
  "egress-blocked": {
    status: 422,
    title: "The URL is not an allowed destination",
  },
  "github-refused": {
    status: 422,
    title: "GitHub did not accept the code or the key",
  },
  "saml-metadata-invalid": {
    status: 422,
    title: "The identity provider's metadata could not be read",
  },
  "actor-not-eligible": {
    status: 422,
    title: "The actor does not exist, is deactivated, or cannot take this role",
  },
  "invalid-move-target": {
    status: 422,
    title: "Tasks can only move to another status of the same project",
  },
  "label-scope-mismatch": {
    status: 422,
    title: "A label belongs to the same project as its group",
  },
  "actor-not-member": {
    status: 422,
    title:
      "An assignee, delegate, or subscriber must be active and able to use the team",
  },
  "handoff-without-change": {
    status: 422,
    title: "A handoff note needs a write that changes the assignee or delegate",
  },
  "status-not-in-project": {
    status: 422,
    title: "A task's status belongs to the task's project",
  },
  "label-not-in-project": {
    status: 422,
    title: "A task's labels are workspace-wide or of the task's project",
  },
  "labels-share-group": {
    status: 422,
    title: "A task carries at most one label from each group",
  },
  "dependency-on-itself": {
    status: 422,
    title: "A task cannot block itself",
  },
  "too-many-pull-requests": {
    status: 422,
    title: "A task links at most 20 pull requests",
  },
  "handoff-needs-change": {
    status: 422,
    title: "A handoff note is written with its hand-off, as handoffNote",
  },
  "comment-parent-not-on-task": {
    status: 422,
    title: "A reply answers a comment of the same task",
  },
  "comment-not-thread": {
    status: 422,
    title: "Only a comment that starts a thread can be resolved",
  },
  "idempotency-key-reused": {
    status: 422,
    title: "This Idempotency-Key came with a different request",
  },
  "view-filter-unsupported": {
    status: 422,
    title: "This server does not know a condition of the view's filter",
  },
  "too-many-attempts": {
    status: 429,
    title: "Too many attempts in a short time",
  },
  "rate-limited": { status: 429, title: "Too many requests" },
  internal: { status: 500, title: "Internal server error" },
  "sso-provider-unavailable": {
    status: 502,
    title: "The identity provider could not be reached",
  },
  "github-unavailable": { status: 502, title: "GitHub could not be reached" },
  "database-unavailable": { status: 503, title: "Database unavailable" },
  "migrations-pending": { status: 503, title: "Database migrations pending" },
  "planning-suspended": { status: 503, title: "Planning is not available" },
} as const;

export type ProblemSlug = keyof typeof problemCatalog;

export type ProblemStatus<Slug extends ProblemSlug> =
  (typeof problemCatalog)[Slug]["status"];

export function problemStatus<Slug extends ProblemSlug>(
  slug: Slug,
): ProblemStatus<Slug> {
  return problemCatalog[slug].status as ProblemStatus<Slug>;
}

export type ProblemType<Slug extends ProblemSlug = ProblemSlug> =
  `urn:resolay:problem:${Slug}`;

export const problemMediaType = "application/problem+json";

export function problemType<Slug extends ProblemSlug>(
  slug: Slug,
): ProblemType<Slug> {
  return `urn:resolay:problem:${slug}`;
}

export function problemFields<Slug extends ProblemSlug>(slug: Slug) {
  return z.object({
    type: z.literal(problemType(slug)),
    title: z.string(),
    status: z.literal(problemStatus(slug)),
    detail: z.string().optional(),
  });
}

export const Problem = z
  .looseObject({
    type: z.string().openapi({ example: "urn:resolay:problem:not-found" }),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
  })
  .openapi("Problem");
export type Problem = z.infer<typeof Problem>;

export function problemResponse(description: string) {
  return {
    description,
    content: { [problemMediaType]: { schema: Problem } },
  };
}

export const RequestPart = z
  .enum(["body", "query", "path", "header", "cookie"])
  .openapi("RequestPart");
export type RequestPart = z.infer<typeof RequestPart>;

export const ValidationIssue = z
  .object({
    in: RequestPart,
    pointer: z.string().openapi({ example: "/title" }),
    detail: z.string(),
  })
  .openapi("ValidationIssue");
export type ValidationIssue = z.infer<typeof ValidationIssue>;

export const retryAfterHeader = {
  description: "Whole seconds to wait before retrying.",
  required: true,
  schema: { type: "integer" as const },
};

export function retryAfterProblemResponse(description: string) {
  return {
    ...problemResponse(description),
    headers: { "Retry-After": retryAfterHeader },
  };
}

export const ValidationProblem = problemFields("validation")
  .extend({ errors: z.array(ValidationIssue) })
  .openapi("ValidationProblem");
export type ValidationProblem = z.infer<typeof ValidationProblem>;

export const validationResponse = {
  description: "The request failed validation.",
  content: { [problemMediaType]: { schema: ValidationProblem } },
};

export const BodyTooLargeProblem = problemFields("body-too-large")
  .extend({ maxBytes: z.number().int().positive() })
  .openapi("BodyTooLargeProblem");
export type BodyTooLargeProblem = z.infer<typeof BodyTooLargeProblem>;

export const bodyTooLargeResponse = {
  description: "The request body is larger than the server reads.",
  content: { [problemMediaType]: { schema: BodyTooLargeProblem } },
};

export const DatabaseUnavailableProblem = problemFields(
  "database-unavailable",
).openapi("DatabaseUnavailableProblem");
export type DatabaseUnavailableProblem = z.infer<
  typeof DatabaseUnavailableProblem
>;

export const MigrationsPendingProblem = problemFields("migrations-pending")
  .extend({ pendingMigrations: z.array(z.string()) })
  .openapi("MigrationsPendingProblem");
export type MigrationsPendingProblem = z.infer<typeof MigrationsPendingProblem>;
