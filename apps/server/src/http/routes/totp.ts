import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  disableTotpRoute,
  enableTotpRoute,
  getTotpRoute,
  regenerateRecoveryCodesRoute,
  resetUserTotpRoute,
  startTotpEnrollmentRoute,
  type ValidationIssue,
} from "@resolay/schema";
import { eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import { audit } from "../../auth/audit.ts";
import {
  passwordHashForUnknownUser,
  verifyPassword,
} from "../../auth/secrets.ts";
import { type ClientInfo, holdSessionAndAccount } from "../../auth/sessions.ts";
import {
  accountFailureTime,
  enforceAccountFailureLimit,
  enforceFailureLimits,
  type TwoFactorAttempt,
} from "../../auth/throttle.ts";
import {
  anySecondFactor,
  base32Encode,
  confirmedStep,
  type EnrolledTotp,
  enableTotp,
  enrollmentCountOf,
  issueEnrollmentToken,
  lockEnrolledTotp,
  lockEnrollmentState,
  newTotpSecret,
  openEnrollmentToken,
  otpauthUri,
  replaceRecoveryCodes,
  type SecondFactor,
  spendSecondFactor,
  turnOffTotp,
} from "../../auth/totp.ts";
import type { Transaction } from "../../db/client.ts";
import { lockUserAccount, lockUserAccounts } from "../../db/locks.ts";
import { actor, appUser, userRecoveryCode, userTotp } from "../../db/schema.ts";
import { usersQuery } from "../../db/users.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeHuman,
  authorizeSession,
  clientInfo,
  holdScope,
} from "../caller.ts";
import { problem } from "../problem.ts";

const unusableEnrollmentToken: ValidationIssue[] = [
  {
    in: "body",
    pointer: "/enrollmentToken",
    detail:
      "The enrollment token is expired, damaged, or another person's. Start the enrollment again.",
  },
];

type CodeRefusal =
  | { outcome: "blocked"; blockedFor: number }
  | { outcome: "invalid" };

type CodeCheck = CodeRefusal | { outcome: "spent"; secondFactor: SecondFactor };

const sessionEnded = { outcome: "session-ended" } as const;

function refuse(
  c: Context<AppEnv>,
  refusal: CodeRefusal | typeof sessionEnded,
) {
  if (refusal.outcome === "session-ended") return problem(c, "unauthenticated");
  if (refusal.outcome === "blocked") {
    c.header("retry-after", String(refusal.blockedFor));
    return problem(c, "too-many-attempts");
  }
  return problem(c, "invalid-credentials");
}

async function lockedBreakGlass(
  tx: Transaction,
  userId: string,
): Promise<boolean> {
  await lockUserAccount(tx, userId, "change");
  const [account] = await tx
    .select({ breakGlass: appUser.breakGlass })
    .from(appUser)
    .where(eq(appUser.actorId, userId));
  return account?.breakGlass ?? false;
}

export function registerTotpRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey, now }: AppDependencies,
): void {
  const checkCode = async (
    tx: Transaction,
    attempt: TwoFactorAttempt,
    client: ClientInfo,
    enrolled: EnrolledTotp,
    code: string,
    accepted: readonly SecondFactor[],
  ): Promise<CodeCheck> => {
    const addressBlockedFor = await enforceFailureLimits(tx, attempt, client);
    if (addressBlockedFor !== null) {
      return { outcome: "blocked", blockedFor: addressBlockedFor };
    }
    const blockedFor = await enforceAccountFailureLimit(
      tx,
      attempt,
      "totp",
      client,
    );
    if (blockedFor !== null) return { outcome: "blocked", blockedFor };
    const secondFactor = await spendSecondFactor(
      tx,
      secretKey,
      enrolled,
      code,
      now(),
      accepted,
    );
    if (secondFactor) return { outcome: "spent", secondFactor };
    await audit(tx, {
      action: attempt.action,
      at: accountFailureTime,
      outcome: "failure",
      userId: attempt.userId,
      client,
      detail: { reason: "totp" },
    });
    return { outcome: "invalid" };
  };

  app.openapi(getTotpRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const [enrolled] = await db
      .select({
        createdAt: userTotp.createdAt,
        recoveryCodesRemaining: sql<number>`(SELECT count(*)::int FROM ${userRecoveryCode} WHERE ${userRecoveryCode.userId} = ${auth.user.id})`,
      })
      .from(userTotp)
      .where(eq(userTotp.userId, auth.user.id));
    return c.json(
      {
        enabled: enrolled !== undefined,
        createdAt: enrolled?.createdAt.toISOString() ?? null,
        recoveryCodesRemaining: enrolled?.recoveryCodesRemaining ?? 0,
      },
      200,
    );
  });

  app.openapi(startTotpEnrollmentRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { password } = c.req.valid("json");
    const { user } = auth;
    const client = clientInfo(c);
    const attempt: TwoFactorAttempt = {
      action: "totpEnable",
      userId: user.id,
      detail: {},
    };
    const outcome = await db.transaction(async (tx) => {
      const addressBlockedFor = await enforceFailureLimits(tx, attempt, client);
      if (addressBlockedFor !== null) {
        return { outcome: "blocked", blockedFor: addressBlockedFor } as const;
      }
      const blockedFor = await enforceAccountFailureLimit(
        tx,
        attempt,
        "password",
        client,
      );
      if (blockedFor !== null)
        return { outcome: "blocked", blockedFor } as const;
      const [account] = await tx
        .select({
          passwordHash: appUser.passwordHash,
          enrollmentCount: enrollmentCountOf(user.id),
          totpEnabled: sql<boolean>`EXISTS (SELECT 1 FROM ${userTotp} WHERE ${userTotp.userId} = ${user.id})`,
        })
        .from(appUser)
        .where(eq(appUser.actorId, user.id));
      const hashMatches = await verifyPassword(
        account?.passwordHash ?? (await passwordHashForUnknownUser()),
        password,
      );
      if (!account?.passwordHash || !hashMatches) {
        await audit(tx, {
          ...attempt,
          at: accountFailureTime,
          outcome: "failure",
          client,
          detail: { reason: "password" },
        });
        return { outcome: "invalid" } as const;
      }
      return account.totpEnabled
        ? ({ outcome: "totp-enabled" } as const)
        : ({
            outcome: "password-confirmed",
            enrollmentCount: account.enrollmentCount,
          } as const);
    });
    switch (outcome.outcome) {
      case "blocked":
      case "invalid":
        return refuse(c, outcome);
      case "totp-enabled":
        return problem(c, "totp-enabled");
      case "password-confirmed": {
        const secret = newTotpSecret();
        return c.json(
          {
            secret: base32Encode(secret),
            otpauthUri: otpauthUri(user.email, secret),
            enrollmentToken: issueEnrollmentToken(
              secretKey,
              { userId: user.id, enrollmentCount: outcome.enrollmentCount },
              secret,
              now(),
            ),
          },
          200,
        );
      }
    }
  });

  app.openapi(enableTotpRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { enrollmentToken, code } = c.req.valid("json");
    const userId = auth.user.id;
    const outcome = await db.transaction(async (tx) => {
      if (
        !(await holdSessionAndAccount(tx, userId, auth.sessionId, "change"))
      ) {
        return sessionEnded;
      }
      const { person, enabled } = await lockEnrollmentState(tx, userId);
      if (enabled) return { outcome: "totp-enabled" } as const;
      const at = now();
      const secret = openEnrollmentToken(
        secretKey,
        enrollmentToken,
        person,
        at,
      );
      if (!secret) return { outcome: "unusable-token" } as const;
      const step = confirmedStep(secret, code, at);
      if (step === null) return { outcome: "invalid" } as const;
      const recoveryCodes = await enableTotp(
        tx,
        secretKey,
        userId,
        secret,
        step,
      );
      if (!recoveryCodes) return { outcome: "totp-enabled" } as const;
      await audit(tx, {
        action: "totpEnable",
        outcome: "success",
        actorId: userId,
        userId,
        client: clientInfo(c),
      });
      return { outcome: "enabled", recoveryCodes } as const;
    });
    switch (outcome.outcome) {
      case "session-ended":
        return problem(c, "unauthenticated");
      case "totp-enabled":
        return problem(c, "totp-enabled");
      case "unusable-token":
        return problem(c, "validation", { errors: unusableEnrollmentToken });
      case "invalid":
        return problem(c, "invalid-credentials");
      case "enabled":
        return c.json({ recoveryCodes: outcome.recoveryCodes }, 200);
    }
  });

  app.openapi(disableTotpRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { code } = c.req.valid("json");
    const userId = auth.user.id;
    const client = clientInfo(c);
    const attempt: TwoFactorAttempt = {
      action: "totpDisable",
      userId,
      detail: {},
    };
    const outcome = await db.transaction(async (tx) => {
      if (
        !(await holdSessionAndAccount(tx, userId, auth.sessionId, "change"))
      ) {
        return sessionEnded;
      }
      if (await lockedBreakGlass(tx, userId)) {
        return { outcome: "break-glass-protected" } as const;
      }
      const enrolled = await lockEnrolledTotp(tx, userId);
      if (!enrolled) return { outcome: "off" } as const;
      const check = await checkCode(
        tx,
        attempt,
        client,
        enrolled,
        code,
        anySecondFactor,
      );
      if (check.outcome !== "spent") return check;
      await turnOffTotp(tx, userId);
      await audit(tx, {
        ...attempt,
        outcome: "success",
        actorId: userId,
        client,
        detail: { secondFactor: check.secondFactor },
      });
      return { outcome: "off" } as const;
    });
    switch (outcome.outcome) {
      case "break-glass-protected":
        return problem(c, "break-glass-protected");
      case "session-ended":
      case "blocked":
      case "invalid":
        return refuse(c, outcome);
      case "off":
        return c.body(null, 204);
    }
  });

  app.openapi(regenerateRecoveryCodesRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { code } = c.req.valid("json");
    const userId = auth.user.id;
    const client = clientInfo(c);
    const attempt: TwoFactorAttempt = {
      action: "recoveryCodesRegenerate",
      userId,
      detail: {},
    };
    const outcome = await db.transaction(async (tx) => {
      if (
        !(await holdSessionAndAccount(tx, userId, auth.sessionId, "change"))
      ) {
        return sessionEnded;
      }
      const enrolled = await lockEnrolledTotp(tx, userId);
      if (!enrolled) return { outcome: "invalid" } as const;
      const check = await checkCode(tx, attempt, client, enrolled, code, [
        "totp",
      ]);
      if (check.outcome !== "spent") return check;
      const recoveryCodes = await replaceRecoveryCodes(tx, userId);
      await audit(tx, {
        ...attempt,
        outcome: "success",
        actorId: userId,
        client,
      });
      return { outcome: "regenerated", recoveryCodes } as const;
    });
    if (outcome.outcome !== "regenerated") return refuse(c, outcome);
    return c.json({ recoveryCodes: outcome.recoveryCodes }, 200);
  });

  app.openapi(resetUserTotpRoute, async (c) => {
    const auth = authorizeSession(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const outcome = await db.transaction(async (tx) => {
      await lockUserAccounts(tx, [id, auth.user.id], "change");
      await holdScope(tx, auth.caller);
      const [caller] = await usersQuery(tx).where(eq(actor.id, auth.user.id));
      if (!caller || caller.deactivatedAt) return "forbidden" as const;
      const [target] = await usersQuery(tx)
        .where(eq(actor.id, id))
        .for("no key update", { of: appUser });
      if (!target) return "not-found" as const;
      if (target.owner && !caller.owner) {
        return "workspace-owner-required" as const;
      }
      if (target.breakGlass) return "break-glass-protected" as const;
      if (target.id === auth.user.id) return "forbidden" as const;
      if (await turnOffTotp(tx, target.id)) {
        await audit(tx, {
          action: "totpReset",
          outcome: "success",
          actorId: auth.user.id,
          userId: target.id,
          client: clientInfo(c),
        });
      }
      return "off" as const;
    });
    if (outcome !== "off") return problem(c, outcome);
    return c.body(null, 204);
  });
}
