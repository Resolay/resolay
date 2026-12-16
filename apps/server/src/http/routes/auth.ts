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
  WorkspaceRole,
} from "@resolay/schema";
import { asc, eq } from "drizzle-orm";
import { audit } from "../../auth/audit.ts";
import { hashPassword, verifyPassword } from "../../auth/secrets.ts";
import { endSession, startSession } from "../../auth/sessions.ts";
import { bootstrapWorkspace } from "../../auth/setup.ts";
import {
  allowedOnlyByBreakGlass,
  type PasswordPolicy,
  passwordPolicyOf,
  passwordSignInAllowed,
} from "../../auth/sign-in-paths.ts";
import { type Attempt, enforceFailureLimits } from "../../auth/throttle.ts";
import { joinedProjects } from "../../db/projects.ts";
import { actor, appUser, identityProvider } from "../../db/schema.ts";
import { toUser, type UserRow, userColumns } from "../../db/users.ts";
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
  | { outcome: "invalid" }
  | { outcome: "signed-in"; user: User; sessionId: string };

type LoginAccount = UserRow & { passwordHash: string | null };

type LoginVerdict =
  | { outcome: "success"; account: LoginAccount; breakGlass: boolean }
  | { outcome: "failure" }
  | {
      outcome: "denied";
      reason: "deactivated" | "local-login-disabled" | "break-glass-off";
    };

function loginVerdict(
  account: LoginAccount | undefined,
  hashMatches: boolean,
  policy: PasswordPolicy,
): LoginVerdict {
  if (!account || account.passwordHash === null || !hashMatches) {
    return { outcome: "failure" };
  }
  if (account.deactivatedAt !== null) {
    return { outcome: "denied", reason: "deactivated" };
  }
  if (!passwordSignInAllowed(account.role, policy)) {
    return {
      outcome: "denied",
      reason:
        account.role === "admin" ? "break-glass-off" : "local-login-disabled",
    };
  }
  return {
    outcome: "success",
    account,
    breakGlass: allowedOnlyByBreakGlass(account.role, policy),
  };
}

export function registerAuthRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey, emailConfigured, breakGlass }: AppDependencies,
): void {
  app.openapi(instanceRoute, async (c) => {
    const [vapidKeys, current, ssoProviders] = await Promise.all([
      readVapidKeys(db, secretKey),
      readWorkspace(db),
      db
        .select({
          slug: identityProvider.slug,
          displayName: identityProvider.displayName,
        })
        .from(identityProvider)
        .where(eq(identityProvider.enabled, true))
        .orderBy(asc(identityProvider.displayName)),
    ]);
    const policyWithoutBreakGlass: PasswordPolicy = {
      localLogin: (current?.settings ?? defaultWorkspaceSettings).localLogin,
      breakGlass: false,
      providerEnabled: ssoProviders.length > 0,
    };
    return c.json(
      Instance.parse({
        setupComplete: current !== null,
        workspaceName: current?.name ?? null,
        ssoProviders,
        passwordSignIn: WorkspaceRole.options.some((role) =>
          passwordSignInAllowed(role, policyWithoutBreakGlass),
        ),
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
      const blockedFor = await enforceFailureLimits(tx, throttled, client.ip);
      if (blockedFor !== null) return { outcome: "blocked", blockedFor };
      const [account] = await tx
        .select({ ...userColumns, passwordHash: appUser.passwordHash })
        .from(appUser)
        .innerJoin(actor, eq(actor.id, appUser.actorId))
        .where(eq(appUser.email, email));
      const [hashMatches, policy] = await Promise.all([
        verifyPassword(
          account?.passwordHash ?? (await passwordHashForUnknownUser()),
          password,
        ),
        passwordPolicyOf(tx, breakGlass),
      ]);
      const verdict = loginVerdict(account, hashMatches, policy);
      await audit(tx, {
        action: "login",
        outcome: verdict.outcome,
        userId: account?.id ?? null,
        ip: client.ip,
        detail: {
          ...throttled.detail,
          ...(verdict.outcome === "denied" && { reason: verdict.reason }),
          ...(verdict.outcome === "success" &&
            verdict.breakGlass && { breakGlass: true }),
        },
      });
      if (verdict.outcome !== "success") return { outcome: "invalid" };
      const sessionId = await startSession(tx, verdict.account.id, client);
      return {
        outcome: "signed-in",
        user: toUser(verdict.account),
        sessionId,
      };
    });
    switch (attempt.outcome) {
      case "blocked":
        c.header("retry-after", String(attempt.blockedFor));
        return problem(c, "too-many-attempts");
      case "invalid":
        return problem(c, "invalid-credentials");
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
