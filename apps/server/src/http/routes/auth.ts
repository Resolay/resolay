import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  Instance,
  instanceRoute,
  loginRoute,
  logoutRoute,
  meRoute,
  Scope,
  setupRoute,
  type User,
} from "@resolay/schema";
import { and, asc, eq, isNull } from "drizzle-orm";
import { audit } from "../../auth/audit.ts";
import { hashPassword, verifyPassword } from "../../auth/secrets.ts";
import { endSession, startSession } from "../../auth/sessions.ts";
import { bootstrapWorkspace } from "../../auth/setup.ts";
import {
  type Attempt,
  blockedForSeconds,
  lockAttempts,
} from "../../auth/throttle.ts";
import { joinedProjects } from "../../db/projects.ts";
import { actor, appUser, identityProvider } from "../../db/schema.ts";
import { toUser, userColumns } from "../../db/users.ts";
import { defaultWorkspaceSettings, readWorkspace } from "../../db/workspace.ts";
import { readVapidKeys } from "../../push/vapid.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorize,
  clearSessionCookie,
  clientInfo,
  setSessionCookie,
} from "../caller.ts";
import { problem } from "../problem.ts";

let unknownUserHash: Promise<string> | undefined;
function passwordHashForUnknownUser(): Promise<string> {
  unknownUserHash ??= hashPassword("resolay-unknown-user-password");
  return unknownUserHash;
}

type LoginAttempt =
  | { outcome: "blocked"; blockedFor: number }
  | { outcome: "invalid" | "local-login-disabled" }
  | { outcome: "signed-in"; user: User; sessionId: string };

export function registerAuthRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey, emailConfigured }: AppDependencies,
): void {
  app.openapi(instanceRoute, async (c) => {
    const vapidKeys = await readVapidKeys(db, secretKey);
    const current = await readWorkspace(db);
    const ssoProviders = await db
      .select({
        slug: identityProvider.slug,
        displayName: identityProvider.displayName,
      })
      .from(identityProvider)
      .where(eq(identityProvider.enabled, true))
      .orderBy(asc(identityProvider.displayName));
    return c.json(
      Instance.parse({
        setupComplete: current !== null,
        workspaceName: current?.name ?? null,
        localLogin: (current?.settings ?? defaultWorkspaceSettings).localLogin,
        ssoProviders,
        emailConfigured,
        vapidPublicKey: vapidKeys?.publicKey ?? null,
      }),
      200,
    );
  });

  app.openapi(setupRoute, async (c) => {
    const { token, ...request } = c.req.valid("json");
    const result = await bootstrapWorkspace(db, request, {
      kind: "setup-token",
      token,
    });
    switch (result.outcome) {
      case "already-complete":
        return problem(c, "not-found");
      case "invalid-token":
        return problem(c, "invalid-setup-token");
      case "complete": {
        const sessionId = await startSession(db, result.user.id, clientInfo(c));
        setSessionCookie(c, sessionId, publicUrl);
        return c.json(result.user, 201);
      }
    }
  });

  app.openapi(loginRoute, async (c) => {
    const { email, password } = c.req.valid("json");
    const client = clientInfo(c);
    const throttled: Attempt = { action: "login", detail: { email } };
    const attempt = await db.transaction(async (tx): Promise<LoginAttempt> => {
      await lockAttempts(tx, throttled, client.ip);
      const blockedFor = await blockedForSeconds(tx, throttled, client.ip);
      if (blockedFor !== null) return { outcome: "blocked", blockedFor };
      const [account] = await tx
        .select({ ...userColumns, passwordHash: appUser.passwordHash })
        .from(appUser)
        .innerJoin(actor, eq(actor.id, appUser.actorId))
        .where(and(eq(appUser.email, email), isNull(actor.deactivatedAt)));
      const storedHash = account?.passwordHash ?? null;
      const hashMatches = await verifyPassword(
        storedHash ?? (await passwordHashForUnknownUser()),
        password,
      );
      const record = (outcome: "failure" | "denied" | "success", extra = {}) =>
        audit(tx, {
          action: "login",
          outcome,
          userId: account?.id ?? null,
          ip: client.ip,
          detail: { ...throttled.detail, ...extra },
        });
      if (!account || storedHash === null || !hashMatches) {
        await record("failure");
        return { outcome: "invalid" };
      }
      const workspace = await readWorkspace(tx);
      if (
        workspace?.settings.localLogin === "admins" &&
        account.role !== "admin"
      ) {
        await record("denied", { reason: "local-login-disabled" });
        return { outcome: "local-login-disabled" };
      }
      await record("success");
      const sessionId = await startSession(tx, account.id, client);
      return { outcome: "signed-in", user: toUser(account), sessionId };
    });
    switch (attempt.outcome) {
      case "blocked":
        c.header("retry-after", String(attempt.blockedFor));
        return problem(c, "too-many-attempts");
      case "invalid":
        return problem(c, "invalid-credentials");
      case "local-login-disabled":
        return problem(c, "local-login-disabled");
      case "signed-in":
        setSessionCookie(c, attempt.sessionId, publicUrl);
        return c.json(attempt.user, 200);
    }
  });

  app.openapi(logoutRoute, async (c) => {
    const credential = c.get("caller")?.credential;
    if (credential?.kind === "session") {
      await endSession(db, credential.sessionId);
    }
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  app.openapi(meRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const { actor: me, scopes } = auth.caller;
    return c.json(
      {
        ...me,
        scopes: Scope.options.filter((scope) => scopes.has(scope)),
        projects: await joinedProjects(db, me.id),
      },
      200,
    );
  });
}
