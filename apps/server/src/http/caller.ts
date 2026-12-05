import type { HttpBindings } from "@hono/node-server";
import { type Scope, sessionCookieName, type User } from "@resolay/schema";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { scopesOfRole } from "../auth/scopes.ts";
import {
  type ClientInfo,
  sessionLifetimeDays,
  userOfSession,
} from "../auth/sessions.ts";
import { actorOfToken, parsePersonalTokenSecret } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { findUser } from "../db/users.ts";
import { problem } from "./problem.ts";

export type Caller = {
  user: User;
  scopes: ReadonlySet<Scope>;
  sessionId: string | null;
};

export type AppEnv = {
  Bindings: Partial<HttpBindings>;
  Variables: { caller: Caller | null };
};

const unsafeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function originCheck(publicUrl: URL): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!unsafeMethods.has(c.req.method) || c.req.header("authorization")) {
      return next();
    }
    const origin = c.req.header("origin");
    const hasSession = getCookie(c, sessionCookieName) !== undefined;
    if ((origin !== undefined || hasSession) && origin !== publicUrl.origin) {
      return problem(c, "origin-mismatch");
    }
    return next();
  };
}

export function resolveCaller(db: Database): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const authorization = c.req.header("authorization");
    if (authorization !== undefined) {
      const caller = await callerOfBearer(db, authorization);
      if (!caller) return problem(c, "unauthenticated");
      c.set("caller", caller);
      return next();
    }
    const sessionId = getCookie(c, sessionCookieName);
    c.set("caller", sessionId ? await callerOfSession(db, sessionId) : null);
    return next();
  };
}

async function callerOfBearer(
  db: Database,
  authorization: string,
): Promise<Caller | null> {
  const [, credential = ""] = /^Bearer (\S+)$/.exec(authorization) ?? [];
  const secret = parsePersonalTokenSecret(credential);
  const token = secret ? await actorOfToken(db, secret) : null;
  const user = token ? await findUser(db, token.actorId) : null;
  if (!token || !user) return null;
  const roleScopes = scopesOfRole(user.role);
  const scopes = token.scopes.filter((scope) => roleScopes.has(scope));
  return { user, scopes: new Set(scopes), sessionId: null };
}

async function callerOfSession(
  db: Database,
  sessionId: string,
): Promise<Caller | null> {
  const userId = await userOfSession(db, sessionId);
  const user = userId ? await findUser(db, userId) : null;
  return user ? { user, scopes: scopesOfRole(user.role), sessionId } : null;
}

export function authorize(c: Context<AppEnv>, scope: Scope) {
  const caller = c.get("caller");
  if (!caller) return { denied: problem(c, "unauthenticated") } as const;
  if (!caller.scopes.has(scope))
    return { denied: problem(c, "forbidden") } as const;
  return { caller } as const;
}

export function clientInfo(c: Context<AppEnv>): ClientInfo {
  return {
    ip: c.env?.incoming?.socket.remoteAddress ?? null,
    userAgent: c.req.header("user-agent") ?? null,
  };
}

export function setSessionCookie(
  c: Context<AppEnv>,
  sessionId: string,
  publicUrl: URL,
): void {
  setCookie(c, sessionCookieName, sessionId, {
    httpOnly: true,
    secure: publicUrl.protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: sessionLifetimeDays * 24 * 60 * 60,
  });
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, sessionCookieName, { path: "/" });
}
