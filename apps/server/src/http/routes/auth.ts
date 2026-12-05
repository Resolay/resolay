import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  instanceRoute,
  loginRoute,
  logoutRoute,
  meRoute,
  setupRoute,
} from "@resolay/schema";
import { and, eq, isNull } from "drizzle-orm";
import { audit } from "../../auth/audit.ts";
import { hashPassword, verifyPassword } from "../../auth/secrets.ts";
import { endSession, startSession } from "../../auth/sessions.ts";
import { bootstrapWorkspace } from "../../auth/setup.ts";
import {
  loginAttemptDetail,
  loginBlockedForSeconds,
} from "../../auth/throttle.ts";
import { actor, appUser } from "../../db/schema.ts";
import { toUser, userColumns } from "../../db/users.ts";
import { defaultWorkspaceSettings, readWorkspace } from "../../db/workspace.ts";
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

export function registerAuthRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl }: AppDependencies,
): void {
  app.openapi(instanceRoute, async (c) => {
    const current = await readWorkspace(db);
    return c.json(
      {
        setupComplete: current !== null,
        workspaceName: current?.name ?? null,
        localLogin: (current?.settings ?? defaultWorkspaceSettings).localLogin,
      },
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
    const blockedFor = await loginBlockedForSeconds(db, email, client.ip);
    if (blockedFor !== null) {
      c.header("retry-after", String(blockedFor));
      return problem(c, "too-many-attempts");
    }
    const [account] = await db
      .select({ ...userColumns, passwordHash: appUser.passwordHash })
      .from(appUser)
      .innerJoin(actor, eq(actor.id, appUser.actorId))
      .where(and(eq(appUser.email, email), isNull(actor.deactivatedAt)));
    const storedHash = account?.passwordHash ?? null;
    const hashMatches = await verifyPassword(
      storedHash ?? (await passwordHashForUnknownUser()),
      password,
    );
    if (!account || storedHash === null || !hashMatches) {
      await audit(db, {
        action: "login",
        outcome: "failure",
        userId: account?.id ?? null,
        ip: client.ip,
        detail: loginAttemptDetail(email),
      });
      return problem(c, "invalid-credentials");
    }
    const workspace = await readWorkspace(db);
    if (
      workspace?.settings.localLogin === "admins" &&
      account.role !== "admin"
    ) {
      await audit(db, {
        action: "login",
        outcome: "denied",
        userId: account.id,
        ip: client.ip,
        detail: {
          ...loginAttemptDetail(email),
          reason: "local-login-disabled",
        },
      });
      return problem(c, "local-login-disabled");
    }
    const sessionId = await startSession(db, account.id, client);
    await audit(db, {
      action: "login",
      outcome: "success",
      userId: account.id,
      ip: client.ip,
      detail: loginAttemptDetail(email),
    });
    setSessionCookie(c, sessionId, publicUrl);
    return c.json(toUser(account), 200);
  });

  app.openapi(logoutRoute, async (c) => {
    const sessionId = c.get("caller")?.sessionId;
    if (sessionId) await endSession(db, sessionId);
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  app.openapi(meRoute, (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    return c.json(auth.caller.user, 200);
  });
}
