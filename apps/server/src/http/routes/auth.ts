import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  getSignInLinkRoute,
  Instance,
  instanceRoute,
  loginRoute,
  logoutRoute,
  meRoute,
  Scope,
  setupRoute,
  signInWithLinkRoute,
  type User,
} from "@resolay/schema";
import { asc, eq } from "drizzle-orm";
import { audit } from "../../auth/audit.ts";
import { hashPassword, verifyPassword } from "../../auth/secrets.ts";
import { endSession, startSession } from "../../auth/sessions.ts";
import { bootstrapWorkspace } from "../../auth/setup.ts";
import {
  signInLinkAdmin,
  signInLinkAudit,
  useSignInLink,
} from "../../auth/sign-in-link.ts";
import { passwordSignInOf } from "../../auth/sign-in-paths.ts";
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
  | { outcome: "success"; account: LoginAccount }
  | { outcome: "failure" }
  | { outcome: "denied"; reason: "deactivated" | "local-login-disabled" };

function loginVerdict(
  account: LoginAccount | undefined,
  hashMatches: boolean,
  passwordSignIn: boolean,
): LoginVerdict {
  if (!account || account.passwordHash === null || !hashMatches) {
    return { outcome: "failure" };
  }
  if (account.deactivatedAt !== null) {
    return { outcome: "denied", reason: "deactivated" };
  }
  if (!passwordSignIn) {
    return { outcome: "denied", reason: "local-login-disabled" };
  }
  return { outcome: "success", account };
}

type SignInLinkAttempt =
  | { outcome: "unusable" }
  | { outcome: "signed-in"; user: User; sessionId: string };

export function registerAuthRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey, emailConfigured }: AppDependencies,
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
    return c.json(
      Instance.parse({
        setupComplete: current !== null,
        workspaceName: current?.name ?? null,
        ssoProviders,
        passwordSignIn: (current?.settings ?? defaultWorkspaceSettings)
          .passwordSignIn,
        emailConfigured,
        vapidPublicKey: vapidKeys?.publicKey ?? null,
      }),
      200,
    );
  });

  app.openapi(setupRoute, async (c) => {
    const { token, ...request } = c.req.valid("json");
    const client = clientInfo(c);
    const result = await bootstrapWorkspace(db, request, {
      kind: "setup-token",
      token,
      client,
    });
    switch (result.outcome) {
      case "already-complete":
        return problem(c, "not-found");
      case "invalid-token":
        return problem(c, "invalid-setup-token");
      case "blocked":
        c.header("retry-after", String(result.blockedFor));
        return problem(c, "too-many-attempts");
      case "complete": {
        const sessionId = await startSession(db, result.user.id, client);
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
      const blockedFor = await enforceFailureLimits(tx, throttled, client);
      if (blockedFor !== null) return { outcome: "blocked", blockedFor };
      const [account] = await tx
        .select({ ...userColumns, passwordHash: appUser.passwordHash })
        .from(appUser)
        .innerJoin(actor, eq(actor.id, appUser.actorId))
        .where(eq(appUser.email, email));
      const [hashMatches, passwordSignIn] = await Promise.all([
        verifyPassword(
          account?.passwordHash ?? (await passwordHashForUnknownUser()),
          password,
        ),
        passwordSignInOf(tx),
      ]);
      const verdict = loginVerdict(account, hashMatches, passwordSignIn);
      await audit(tx, {
        action: "login",
        ...(verdict.outcome === "success"
          ? { outcome: verdict.outcome, actorId: verdict.account.id }
          : { outcome: verdict.outcome }),
        userId: account?.id ?? null,
        client,
        detail: {
          ...throttled.detail,
          ...(verdict.outcome === "denied" && { reason: verdict.reason }),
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

  app.openapi(getSignInLinkRoute, async (c) => {
    const { token } = c.req.valid("param");
    const account = await signInLinkAdmin(db, token);
    if (!account) return problem(c, "not-found");
    return c.json({ email: toUser(account).email }, 200);
  });

  app.openapi(signInWithLinkRoute, async (c) => {
    const { token } = c.req.valid("param");
    const client = clientInfo(c);
    const attempt = await db.transaction(
      async (tx): Promise<SignInLinkAttempt> => {
        const used = await useSignInLink(tx, token);
        await audit(tx, signInLinkAudit(used, client));
        if (used.outcome !== "accepted") return { outcome: "unusable" };
        const sessionId = await startSession(tx, used.account.id, client);
        return {
          outcome: "signed-in",
          user: toUser(used.account),
          sessionId,
        };
      },
    );
    if (attempt.outcome === "unusable") return problem(c, "not-found");
    setSessionCookie(c, attempt.sessionId, publicUrl);
    return c.json(attempt.user, 200);
  });

  app.openapi(logoutRoute, async (c) => {
    const caller = c.get("caller");
    if (caller?.credential.kind === "session") {
      const { sessionId } = caller.credential;
      await db.transaction(async (tx) => {
        if (!(await endSession(tx, sessionId))) return;
        await audit(tx, {
          action: "logout",
          outcome: "success",
          actorId: caller.actor.id,
          userId: caller.actor.id,
          client: clientInfo(c),
        });
      });
    }
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  app.openapi(meRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const { actor: me, scopes } = auth.caller;
    const [projects, [account]] = await Promise.all([
      joinedProjects(db, me.id),
      me.kind === "human"
        ? db
            .select({ passwordHash: appUser.passwordHash })
            .from(appUser)
            .where(eq(appUser.actorId, me.id))
        : [],
    ]);
    const callerFields = {
      scopes: Scope.options.filter((scope) => scopes.has(scope)),
      projects,
    };
    if (me.kind === "agent") return c.json({ ...me, ...callerFields }, 200);
    return c.json(
      { ...me, ...callerFields, hasPassword: Boolean(account?.passwordHash) },
      200,
    );
  });
}
