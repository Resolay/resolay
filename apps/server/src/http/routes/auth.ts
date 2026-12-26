import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  getSignInLinkRoute,
  Instance,
  instanceRoute,
  loginRoute,
  logoutRoute,
  meRoute,
  previewSignInLinkRoute,
  Scope,
  setupRoute,
  signInWithLinkRoute,
  signInWithLinkTokenRoute,
  type User,
  updateMeRoute,
} from "@resolay/schema";
import { asc, eq } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { audit } from "../../auth/audit.ts";
import {
  countKnownBrowserFailure,
  knownBrowserCookieName,
  lockKnownBrowser,
} from "../../auth/known-browsers.ts";
import {
  passwordHashForUnknownUser,
  verifyPassword,
} from "../../auth/secrets.ts";
import {
  endSession,
  holdSessionAndAccount,
  type StartedSession,
  startSession,
} from "../../auth/sessions.ts";
import { bootstrapWorkspace } from "../../auth/setup.ts";
import {
  signInLinkAdmin,
  signInLinkAudit,
  useSignInLink,
} from "../../auth/sign-in-link.ts";
import {
  holdPasswordSignIn,
  passwordSignInOf,
} from "../../auth/sign-in-paths.ts";
import { type Attempt, enforceFailureLimits } from "../../auth/throttle.ts";
import {
  anySecondFactor,
  lockEnrolledTotp,
  type SecondFactor,
  spendSecondFactor,
} from "../../auth/totp.ts";
import type { Transaction } from "../../db/client.ts";
import { lockActor, lockUserAccount } from "../../db/locks.ts";
import { joinedProjects } from "../../db/projects.ts";
import { actor, appUser, identityProvider } from "../../db/schema.ts";
import {
  findUserRow,
  toUser,
  type UserRow,
  userColumns,
} from "../../db/users.ts";
import { defaultWorkspaceSettings, readWorkspace } from "../../db/workspace.ts";
import { actorChanged } from "../../events/actor-events.ts";
import { transactWithEvents } from "../../events/log.ts";
import { readVapidKeys } from "../../push/vapid.ts";
import type { SecretKey } from "../../secret-box.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorize,
  authorizeSession,
  clearSessionCookie,
  clientInfo,
  sessionHashOfCaller,
  setSignInCookies,
} from "../caller.ts";
import { problem } from "../problem.ts";

type LoginAttempt =
  | { outcome: "blocked"; blockedFor: number }
  | { outcome: "invalid" }
  | { outcome: "totp-required" }
  | { outcome: "signed-in"; user: User; session: StartedSession };

type LoginAccount = UserRow & { passwordHash: string | null };

type LoginVerdict =
  | {
      outcome: "success";
      account: LoginAccount;
      secondFactor: SecondFactor | null;
    }
  | { outcome: "failure"; reason: "totp" | null }
  | { outcome: "denied"; reason: "deactivated" | "local-login-disabled" }
  | { outcome: "totp-required" };

function loginAccounts(tx: Transaction) {
  return tx
    .select({ ...userColumns, passwordHash: appUser.passwordHash })
    .from(appUser)
    .innerJoin(actor, eq(actor.id, appUser.actorId));
}

function loginVerdict(
  account: LoginAccount | undefined,
  hashMatches: boolean,
  passwordSignIn: boolean,
): LoginVerdict {
  if (!account || account.passwordHash === null || !hashMatches) {
    return { outcome: "failure", reason: null };
  }
  if (account.deactivatedAt !== null) {
    return { outcome: "denied", reason: "deactivated" };
  }
  if (!passwordSignIn) {
    return { outcome: "denied", reason: "local-login-disabled" };
  }
  return { outcome: "success", account, secondFactor: null };
}

type SecondFactorCheck = {
  secretKey: SecretKey;
  code: string | undefined;
  now: () => Date;
};

async function withSecondFactor(
  tx: Transaction,
  initialVerdict: LoginVerdict,
  { secretKey, code, now }: SecondFactorCheck,
): Promise<LoginVerdict> {
  if (initialVerdict.outcome !== "success") return initialVerdict;
  const userId = initialVerdict.account.id;
  const passwordSignIn = await holdPasswordSignIn(tx);
  await lockUserAccount(tx, userId, "share");
  const enrolled = await lockEnrolledTotp(tx, userId);
  const [account] = await loginAccounts(tx).where(eq(appUser.actorId, userId));
  const verdict = loginVerdict(
    account,
    account?.passwordHash === initialVerdict.account.passwordHash,
    passwordSignIn,
  );
  if (verdict.outcome !== "success") return verdict;
  if (!enrolled) return verdict;
  if (code === undefined) return { outcome: "totp-required" };
  const secondFactor = await spendSecondFactor(
    tx,
    secretKey,
    enrolled,
    code,
    now(),
    anySecondFactor,
  );
  return secondFactor
    ? { ...verdict, secondFactor }
    : { outcome: "failure", reason: "totp" };
}

function loginAuditOf(verdict: LoginVerdict) {
  switch (verdict.outcome) {
    case "success":
      return {
        outcome: "success",
        actorId: verdict.account.id,
        detail: verdict.secondFactor && { secondFactor: verdict.secondFactor },
      } as const;
    case "failure":
    case "denied":
      return {
        outcome: verdict.outcome,
        detail: verdict.reason && { reason: verdict.reason },
      } as const;
    case "totp-required":
      return null;
  }
}

type SignInLinkAttempt =
  | { outcome: "unusable" }
  | { outcome: "signed-in"; user: User; session: StartedSession };

export function registerAuthRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey, emailConfigured, now }: AppDependencies,
): void {
  app.openapi(instanceRoute, async (c) => {
    const [vapidKeys, current, ssoProviders] = await Promise.all([
      readVapidKeys(db, secretKey),
      readWorkspace(db),
      db
        .select({
          slug: identityProvider.slug,
          displayName: identityProvider.displayName,
          protocol: identityProvider.protocol,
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
        if (result.session === null) {
          throw new Error("Web setup must create a session");
        }
        setSignInCookies(c, result.session, publicUrl);
        return c.json(result.user, 201);
      }
    }
  });

  app.openapi(loginRoute, async (c) => {
    const { email, password, code } = c.req.valid("json");
    const client = clientInfo(c);
    const attempt = await db.transaction(async (tx): Promise<LoginAttempt> => {
      const browser = await lockKnownBrowser(tx, email, (userId) =>
        getCookie(c, knownBrowserCookieName(userId)),
      );
      const throttled: Attempt = {
        action: "login",
        detail: browser === undefined ? { email } : { email, browser },
      };
      const blockedFor = await enforceFailureLimits(tx, throttled, client);
      if (blockedFor !== null) return { outcome: "blocked", blockedFor };
      const [account] = await loginAccounts(tx).where(eq(appUser.email, email));
      const [hashMatches, passwordSignIn] = await Promise.all([
        verifyPassword(
          account?.passwordHash ?? (await passwordHashForUnknownUser()),
          password,
        ),
        passwordSignInOf(tx),
      ]);
      const verdict = await withSecondFactor(
        tx,
        loginVerdict(account, hashMatches, passwordSignIn),
        { secretKey, code, now },
      );
      const audited = loginAuditOf(verdict);
      if (audited) {
        await audit(tx, {
          action: "login",
          ...audited,
          userId: account?.id ?? null,
          client,
          detail: { ...throttled.detail, ...audited.detail },
        });
        if (browser !== undefined && audited.outcome !== "success") {
          await countKnownBrowserFailure(tx, browser);
        }
      }
      switch (verdict.outcome) {
        case "success": {
          const session = await startSession(
            tx,
            verdict.account.id,
            client,
            "password",
            sessionHashOfCaller(c),
            {
              sentCookie: getCookie(
                c,
                knownBrowserCookieName(verdict.account.id),
              ),
            },
          );
          return {
            outcome: "signed-in",
            user: toUser(verdict.account),
            session,
          };
        }
        case "totp-required":
          return verdict;
        case "failure":
        case "denied":
          return { outcome: "invalid" };
      }
    });
    switch (attempt.outcome) {
      case "blocked": {
        c.header("retry-after", String(attempt.blockedFor));
        const minutes = Math.ceil(attempt.blockedFor / 60);
        return problem(c, "too-many-attempts", {
          detail: `Too many failed sign-ins. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}. If you have signed in to this account in another browser, you can still sign in there.`,
        });
      }
      case "invalid":
        return problem(c, "invalid-credentials");
      case "totp-required":
        return problem(c, "totp-required");
      case "signed-in":
        setSignInCookies(c, attempt.session, publicUrl);
        return c.json(attempt.user, 200);
    }
  });

  const previewSignInLink = async (c: Context<AppEnv>, token: string) => {
    const account = await signInLinkAdmin(db, token);
    if (!account) return problem(c, "not-found");
    return c.json({ email: toUser(account).email }, 200);
  };
  app.openapi(getSignInLinkRoute, (c) =>
    previewSignInLink(c, c.req.valid("param").token),
  );
  app.openapi(previewSignInLinkRoute, (c) =>
    previewSignInLink(c, c.req.valid("json").token),
  );

  const signInWithLink = async (c: Context<AppEnv>, token: string) => {
    const client = clientInfo(c);
    const attempt = await db.transaction(
      async (tx): Promise<SignInLinkAttempt> => {
        const used = await useSignInLink(tx, token);
        await audit(tx, signInLinkAudit(used, client));
        if (used.outcome !== "accepted") return { outcome: "unusable" };
        const session = await startSession(
          tx,
          used.account.id,
          client,
          "link",
          sessionHashOfCaller(c),
        );
        return {
          outcome: "signed-in",
          user: toUser(used.account),
          session,
        };
      },
    );
    if (attempt.outcome === "unusable") return problem(c, "not-found");
    setSignInCookies(c, attempt.session, publicUrl);
    return c.json(attempt.user, 200);
  };
  app.openapi(signInWithLinkRoute, (c) =>
    signInWithLink(c, c.req.valid("param").token),
  );
  app.openapi(signInWithLinkTokenRoute, (c) =>
    signInWithLink(c, c.req.valid("json").token),
  );

  app.openapi(logoutRoute, async (c) => {
    const caller = c.get("caller");
    if (caller?.credential.kind === "session") {
      const { sessionId } = caller.credential;
      await db.transaction(async (tx) => {
        await lockUserAccount(tx, caller.actor.id, "change");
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
    const { actor: me, scopes, credential } = auth.caller;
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
      teams: projects,
      session:
        credential.kind === "session"
          ? { endsAt: credential.endsAt.toISOString() }
          : null,
    };
    if (me.kind === "agent") return c.json({ ...me, ...callerFields }, 200);
    return c.json(
      { ...me, ...callerFields, hasPassword: Boolean(account?.passwordHash) },
      200,
    );
  });

  app.openapi(updateMeRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { displayName } = c.req.valid("json");
    const { result } = await transactWithEvents<User | null>(db, async (tx) => {
      if (
        !(await holdSessionAndAccount(
          tx,
          auth.user.id,
          auth.sessionId,
          "change",
        ))
      ) {
        return { result: null, events: [] };
      }
      await lockActor(tx, auth.user.id, "change");
      const row = await findUserRow(tx, auth.user.id);
      if (!row || row.deactivatedAt) return { result: null, events: [] };
      const before = toUser(row);
      if (before.displayName === displayName)
        return { result: before, events: [] };
      await tx
        .update(actor)
        .set({ displayName })
        .where(eq(actor.id, auth.user.id));
      await audit(tx, {
        action: "userUpdate",
        outcome: "success",
        actorId: auth.user.id,
        userId: auth.user.id,
        client: clientInfo(c),
        detail: { displayName },
      });
      const after = { ...before, displayName };
      return { result: after, events: actorChanged(after, before, after) };
    });
    return result ? c.json(result, 200) : problem(c, "unauthenticated");
  });
}
