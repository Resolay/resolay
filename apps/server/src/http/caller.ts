import type { HttpBindings } from "@hono/node-server";
import {
  type Actor,
  type Scope,
  samlAcsRoute,
  scopesHeldBy,
  sessionCookieName,
} from "@resolay/schema";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { holderOf } from "../auth/scopes.ts";
import {
  type ClientInfo,
  sessionLifetimeDays,
  userOfSession,
} from "../auth/sessions.ts";
import {
  actorOfToken,
  parseTokenSecret,
  type TokenKind,
} from "../auth/tokens.ts";
import { findAgent } from "../db/agents.ts";
import type { Database, Queryable } from "../db/client.ts";
import { findUser } from "../db/users.ts";
import { clientAddress, type TrustedProxies } from "./client-address.ts";
import { problem } from "./problem.ts";

export type Caller = {
  actor: Actor;
  scopes: ReadonlySet<Scope>;
  credential: { kind: "session"; sessionId: string } | { kind: "token" };
};

const findActorOfKind: Record<
  TokenKind,
  (db: Queryable, id: string) => Promise<Actor | null>
> = { human: findUser, agent: findAgent };

export type AppEnv = {
  Bindings: Partial<HttpBindings>;
  Variables: { caller: Caller | null; client: ClientInfo };
};

const unsafeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const samlAcsPath = new RegExp(
  `^${samlAcsRoute.path.replace("{slug}", "[^/]+")}$`,
);

function postedByAnIdentityProvider(c: Context<AppEnv>): boolean {
  return c.req.method === "POST" && samlAcsPath.test(c.req.path);
}

export function originCheck(publicUrl: URL): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (
      !unsafeMethods.has(c.req.method) ||
      c.req.header("authorization") ||
      postedByAnIdentityProvider(c)
    ) {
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

export function resolveClient(
  trustedProxies: TrustedProxies,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set("client", {
      ip: clientAddress(
        trustedProxies,
        c.env?.incoming?.socket.remoteAddress ?? null,
        c.req.header("x-forwarded-for"),
      ),
      userAgent: c.req.header("user-agent") ?? null,
    });
    return next();
  };
}

export function resolveCaller(
  db: Database,
  publicUrl: URL,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const authorization = c.req.header("authorization");
    if (authorization !== undefined) {
      const caller = await callerOfBearer(db, authorization);
      if (!caller) return problem(c, "unauthenticated");
      c.set("caller", caller);
      return next();
    }
    const sessionId = getCookie(c, sessionCookieName);
    const session = sessionId ? await callerOfSession(db, sessionId) : null;
    if (session?.renewed && sessionId) {
      setSessionCookie(c, sessionId, publicUrl);
    }
    c.set("caller", session?.caller ?? null);
    return next();
  };
}

export async function callerOfBearer(
  db: Database,
  authorization: string,
): Promise<Caller | null> {
  const [, credential = ""] = /^Bearer (\S+)$/.exec(authorization) ?? [];
  const presented = parseTokenSecret(credential);
  const token = presented ? await actorOfToken(db, presented) : null;
  const actor =
    presented && token
      ? await findActorOfKind[presented.kind](db, token.actorId)
      : null;
  if (!token || !actor) return null;
  const held = scopesHeldBy(holderOf(actor));
  const scopes = token.scopes.filter((scope) => held.has(scope));
  return { actor, scopes: new Set(scopes), credential: { kind: "token" } };
}

async function callerOfSession(
  db: Database,
  sessionId: string,
): Promise<{ caller: Caller; renewed: boolean } | null> {
  const session = await userOfSession(db, sessionId);
  const user = session ? await findUser(db, session.userId) : null;
  if (!session || !user) return null;
  return {
    caller: {
      actor: user,
      scopes: scopesHeldBy(user.role),
      credential: { kind: "session", sessionId },
    },
    renewed: session.renewed,
  };
}

export function authorize(c: Context<AppEnv>, scope: Scope) {
  const caller = c.get("caller");
  if (!caller) return { denied: problem(c, "unauthenticated") } as const;
  if (!caller.scopes.has(scope))
    return { denied: problem(c, "forbidden") } as const;
  return { caller } as const;
}

export function authorizeHuman(c: Context<AppEnv>, scope: Scope) {
  const auth = authorize(c, scope);
  if (!auth.caller) return auth;
  const { actor } = auth.caller;
  if (actor.kind !== "human") {
    return { denied: problem(c, "humans-only") } as const;
  }
  return { caller: auth.caller, user: actor } as const;
}

export function clientInfo(c: Context<AppEnv>): ClientInfo {
  return c.get("client");
}

export function authorizeSession(c: Context<AppEnv>, scope: Scope) {
  const auth = authorizeHuman(c, scope);
  if (!auth.caller) return auth;
  const { credential } = auth.caller;
  if (credential.kind !== "session") {
    return { denied: problem(c, "session-required") } as const;
  }
  return { ...auth, sessionId: credential.sessionId } as const;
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
