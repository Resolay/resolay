import { OpenAPIHono } from "@hono/zod-openapi";
import {
  deleteTeamRoute,
  getTeamDeletionPreviewRoute,
  healthzRoute,
  listDeletedTeamsRoute,
  openApiDocument,
  openApiDocumentRoute,
  readyzRoute,
  restoreTeamRoute,
} from "@resolay/schema";
import { HTTPException } from "hono/http-exception";
import type pg from "pg";
import { type Database, isUnstorableText } from "../db/client.ts";
import { pendingMigrations } from "../db/migrations.ts";
import { queryFailure } from "../db/query-failure.ts";
import { type EgressAllowList, NameTimeoutError } from "../events/egress.ts";
import type { GitHubLink } from "../github/client.ts";
import type { SecretKey } from "../secret-box.ts";
import {
  type AppEnv,
  NotWorkspaceOwner,
  originCheck,
  refuseAnotherPerson,
  refuseUnknownCredentials,
  resolveCaller,
  resolveClient,
} from "./caller.ts";
import type { TrustedProxies } from "./client-address.ts";
import { problem, validationHook } from "./problem.ts";
import type { Clock } from "./rate-limit.ts";
import { requestBodyLimit } from "./request-body-limit.ts";
import { registerActivityRoute } from "./routes/activity.ts";
import { registerAgentRoutes } from "./routes/agents.ts";
import { registerAuditRoutes } from "./routes/audit.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerChatIntegrationRoutes } from "./routes/chat-integrations.ts";
import { registerCommentRoutes } from "./routes/comments.ts";
import { registerCommitmentRoutes } from "./routes/commitments.ts";
import { registerEventRoutes } from "./routes/events.ts";
import { registerFavoriteRoutes } from "./routes/favorites.ts";
import { registerGitHubRoutes } from "./routes/github.ts";
import { registerGitHubWebhook } from "./routes/github-webhook.ts";
import { registerIdentityProviderRoutes } from "./routes/identity-providers.ts";
import { registerInitiativeOutcomeRoutes } from "./routes/initiative-outcomes.ts";
import { registerPlannedTaskRoutes } from "./routes/initiative-tasks.ts";
import { registerInitiativeRoutes } from "./routes/initiatives.ts";
import { registerLabelRoutes } from "./routes/labels.ts";
import { registerMcpRoutes } from "./routes/mcp.ts";
import { registerMilestoneRoutes } from "./routes/milestones.ts";
import { registerNotificationRoutes } from "./routes/notifications.ts";
import {
  registerOAuthConsentRoute,
  registerOAuthGrantRoutes,
  registerOAuthRoutes,
} from "./routes/oauth.ts";
import { registerOAuthClientRoutes } from "./routes/oauth-clients.ts";
import { registerOutcomeRoutes } from "./routes/outcomes.ts";
import { registerProjectRoutes } from "./routes/projects.ts";
import { registerPushSubscriptionRoutes } from "./routes/push-subscriptions.ts";
import { registerRequiredWorkRoutes } from "./routes/required-work.ts";
import { registerSamlRoutes } from "./routes/saml.ts";
import { registerSsoRoutes } from "./routes/sso.ts";
import { registerStatusRoutes } from "./routes/statuses.ts";
import { registerTaskRoutes } from "./routes/tasks.ts";
import { registerTemplateRoutes } from "./routes/templates.ts";
import { registerTokenRoutes } from "./routes/tokens.ts";
import { registerTotpRoutes } from "./routes/totp.ts";
import { registerUserRoutes } from "./routes/users.ts";
import { registerViewPreferencesRoutes } from "./routes/view-preferences.ts";
import { registerViewRoutes } from "./routes/views.ts";
import { registerWebhookRoutes } from "./routes/webhooks.ts";
import { registerWorkspaceRoutes } from "./routes/workspace.ts";
import { securityHeaders } from "./security-headers.ts";
import { serveWebApp, type WebApp } from "./web-app.ts";

export type AppDependencies = {
  pool: pg.Pool;
  db: Database;
  publicUrl: URL;
  trustedProxies: TrustedProxies;
  secretKey: SecretKey;
  egressAllow: EgressAllowList;
  pushEgressAllow: EgressAllowList;
  github: GitHubLink;
  listRepositories: () => Promise<boolean>;
  webApp: WebApp | null;
  emailConfigured: boolean;
  oauthSignIn: boolean;
  oauthClientRegistration: boolean;
  planning: "open" | "closed";
  now: Clock;
};

let servedDocument: ReturnType<typeof openApiDocument> | undefined;

export function createApp(dependencies: AppDependencies) {
  const { pool, db, publicUrl, trustedProxies, now } = dependencies;
  const app = new OpenAPIHono<AppEnv>({ defaultHook: validationHook });
  app.onError((error, c) => {
    if (error instanceof HTTPException && error.status === 403) {
      return problem(
        c,
        error instanceof NotWorkspaceOwner
          ? "workspace-owner-required"
          : "forbidden",
      );
    }
    if (error instanceof HTTPException && error.status < 500) {
      return problem(c, "validation", {
        errors: [{ in: "body", pointer: "", detail: error.message }],
      });
    }
    if (error instanceof NameTimeoutError) {
      return problem(c, "egress-blocked", {
        detail: "The name in the URL did not resolve in time.",
      });
    }
    if (isUnstorableText(error)) {
      const part = c.req.url.includes("%00") ? "query" : "body";
      const detail = "Text cannot hold a NUL character.";
      return problem(c, "validation", {
        errors: [{ in: part, pointer: "", detail }],
      });
    }
    process.stderr.write(`${queryFailure(error) ?? error.stack ?? error}\n`);
    return problem(c, "internal");
  });

  app.use(securityHeaders);
  app.use("/oauth/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
  });
  app.use(resolveClient(trustedProxies), resolveCaller(db, now));
  registerGitHubWebhook(app, dependencies);
  app.use(requestBodyLimit);

  app.openapi(healthzRoute, (c) => c.json({ status: "ok" as const }, 200));

  app.openapi(readyzRoute, async (c) => {
    let pending: string[];
    try {
      pending = await pendingMigrations(pool);
    } catch {
      return problem(c, "database-unavailable");
    }
    if (pending.length > 0) {
      return problem(c, "migrations-pending", { pendingMigrations: pending });
    }
    return c.json({ status: "ready" as const }, 200);
  });

  registerOAuthRoutes(app, dependencies);
  registerMcpRoutes(app, dependencies);

  for (const route of [
    getTeamDeletionPreviewRoute,
    deleteTeamRoute,
    listDeletedTeamsRoute,
    restoreTeamRoute,
  ])
    app.on(route.method, route.getRoutingPath(), async (c, next) => {
      c.header("cache-control", "no-store");
      if (c.req.header("authorization") !== undefined)
        return problem(c, "session-required");
      return next();
    });
  app.use(
    "/api/v1/*",
    originCheck(publicUrl),
    refuseUnknownCredentials,
    refuseAnotherPerson,
  );
  app.openapi(openApiDocumentRoute, (c) => {
    servedDocument ??= openApiDocument();
    return c.json(servedDocument, 200);
  });
  registerAuthRoutes(app, dependencies);
  registerTokenRoutes(app, dependencies);
  registerTotpRoutes(app, dependencies);
  if (dependencies.oauthSignIn) registerOAuthConsentRoute(app, dependencies);
  registerOAuthGrantRoutes(app, dependencies);
  registerOAuthClientRoutes(app, dependencies);
  registerUserRoutes(app, dependencies);
  registerWorkspaceRoutes(app, dependencies);
  registerAgentRoutes(app, dependencies);
  registerProjectRoutes(app, dependencies);
  registerOutcomeRoutes(app, dependencies);
  registerInitiativeRoutes(app, dependencies);
  registerRequiredWorkRoutes(app, dependencies);
  registerPlannedTaskRoutes(app, dependencies);
  registerInitiativeOutcomeRoutes(app, dependencies);
  registerMilestoneRoutes(app, dependencies);
  registerCommitmentRoutes(app, dependencies);
  registerStatusRoutes(app, dependencies);
  registerLabelRoutes(app, dependencies);
  registerTaskRoutes(app, dependencies);
  registerActivityRoute(app, dependencies);
  registerCommentRoutes(app, dependencies);
  registerEventRoutes(app, dependencies);
  registerWebhookRoutes(app, dependencies);
  registerChatIntegrationRoutes(app, dependencies);
  registerNotificationRoutes(app, dependencies);
  registerPushSubscriptionRoutes(app, dependencies);
  registerViewPreferencesRoutes(app, dependencies);
  registerTemplateRoutes(app, dependencies);
  registerViewRoutes(app, dependencies);
  registerFavoriteRoutes(app, dependencies);
  registerSsoRoutes(app, dependencies);
  registerSamlRoutes(app, dependencies);
  registerIdentityProviderRoutes(app, dependencies);
  registerAuditRoutes(app, dependencies);
  registerGitHubRoutes(app, dependencies);
  app.all("/api/*", (c) => problem(c, "not-found"));
  app.all("/.well-known/*", (c) => problem(c, "not-found"));

  if (dependencies.webApp) serveWebApp(app, dependencies.webApp);

  return app;
}
