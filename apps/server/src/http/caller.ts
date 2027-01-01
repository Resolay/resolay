import type { HttpBindings } from "@hono/node-server";
import {
  ActorId,
  type Agent,
  type McpEndpoint,
  type OAuthAccess,
  type OAuthError,
  type Scope,
  samlAcsRoute,
  scopesHeldBy,
  sessionCookieName,
  type User,
} from "@resolay/schema";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import {
  knownBrowserCookieName,
  knownBrowserLifetimeDays,
} from "../auth/known-browsers.ts";
import { holderOf, type WorkspaceAuthority } from "../auth/scopes.ts";
import {
  type ClientInfo,
  type StartedSession,
  sessionHashOf,
  sessionLifetimeDays,
  userOfSession,
} from "../auth/sessions.ts";
import {
  bearerOfToken,
  markBearerUsed,
  parseTokenSecret,
  type TokenBearer,
} from "../auth/tokens.ts";
import { findAgent } from "../db/agents.ts";
import type { Database, Queryable, Transaction } from "../db/client.ts";
import { lockUserAccount } from "../db/locks.ts";
import { visitsPublicTeams } from "../db/projects.ts";
import type { EventConnection } from "../db/schema.ts";
import { findUserRow, toUser } from "../db/users.ts";
import { personAsking } from "../events/egress.ts";
import { requestConnection } from "../events/log.ts";
import { clientAddress, type TrustedProxies } from "./client-address.ts";
import { problem } from "./problem.ts";
import {
  admitRequest,
  bucketOf,
  type Clock,
  type CountedSurface,
  countedSurface,
} from "./rate-limit.ts";

export type Caller = {
  actor: User | Agent;
  owner: boolean;
  authority: WorkspaceAuthority;
  scopes: ReadonlySet<Scope>;
  visits?: boolean;
  credential:
    | { kind: "session"; sessionId: string; endsAt: Date }
    | { kind: "token" }
    | {
        kind: "oauth";
        connection: EventConnection;
        endpoint: McpEndpoint;
        maximumAccess: OAuthAccess;
      };
};

const mcpScopes = new Set<Scope>(["read", "tasks:write", "comments:write"]);

function scopesForAuthority(
  scopes: ReadonlySet<Scope>,
  authority: WorkspaceAuthority,
): ReadonlySet<Scope> {
  return authority === "mcp" ? scopes.intersection(mcpScopes) : scopes;
}

function credentialOf(bearer: TokenBearer): Caller["credential"] {
  return bearer.kind === "oauth"
    ? {
        kind: "oauth",
        connection: bearer.connection,
        endpoint: bearer.endpoint,
        maximumAccess: bearer.maximumAccess,
      }
    : { kind: "token" };
}

export type AppEnv = {
  Bindings: Partial<HttpBindings> & { mcpEndpoint?: McpEndpoint };
  Variables: {
    caller: Caller | null;
    planner: Caller;
    credentialsRefused: boolean;
    client: ClientInfo;
  };
};

const unsafeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const samlAcsPath = new RegExp(
  `^${samlAcsRoute.path.replace("{slug}", "[^/]+")}$`,
);

export function isSamlAcsPost(c: Context): boolean {
  return c.req.method === "POST" && samlAcsPath.test(c.req.path);
}

export function originCheck(publicUrl: URL): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (
      !unsafeMethods.has(c.req.method) ||
      c.req.header("authorization") ||
      isSamlAcsPost(c)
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

function comesThroughMcp(c: Context<AppEnv>): boolean {
  return (
    (c.env?.mcpEndpoint ?? null) !== null ||
    c.req.header("Resolay-Client") === "mcp"
  );
}

async function presentedCaller(
  c: Context<AppEnv>,
  db: Database,
): Promise<Caller | "refused" | null> {
  const via = c.env?.mcpEndpoint ?? null;
  const authority = comesThroughMcp(c) ? "mcp" : "full";
  const authorization = c.req.header("authorization");
  if (authorization !== undefined) {
    return (
      (await callerOfBearer(db, authorization, via, authority)) ?? "refused"
    );
  }
  const sessionId = getCookie(c, sessionCookieName);
  return sessionId ? callerOfSession(db, sessionId, authority) : null;
}

function rateLimited(c: Context<AppEnv>, surface: CountedSurface): Response {
  if (surface !== "tokenEndpoint") return problem(c, "rate-limited");
  c.header("cache-control", "no-store");
  c.header("pragma", "no-cache");
  const body: OAuthError = {
    error: "invalid_request",
    error_description: "Rate limited",
  };
  return c.json(body, 429);
}

export function resolveCaller(
  db: Database,
  now: Clock,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const surface = countedSurface(c.req.path);
    if (surface === null) return next();
    const presented = surface === "api" ? await presentedCaller(c, db) : null;
    const caller = presented === "refused" ? null : presented;
    const bucket = bucketOf(caller, clientInfo(c).ip);
    if (bucket && !(await admitRequest(c, db, bucket, now()))) {
      return rateLimited(c, surface);
    }
    c.set("caller", caller);
    c.set("credentialsRefused", presented === "refused");
    const credential = caller?.credential;
    const person =
      caller?.actor.kind === "agent" ? caller.actor.ownerId : caller?.actor.id;
    return requestConnection.run(
      credential?.kind === "oauth" ? credential.connection : null,
      () => personAsking.run(person, next),
    );
  };
}

export const refuseUnknownCredentials: MiddlewareHandler<AppEnv> = async (
  c,
  next,
) => (c.get("credentialsRefused") ? problem(c, "unauthenticated") : next());

export const refuseAnotherPerson: MiddlewareHandler<AppEnv> = async (
  c,
  next,
) => {
  const caller = c.get("caller");
  const expected = c.req.header("Resolay-Expected-User");
  return caller?.credential.kind === "session" &&
    expected !== undefined &&
    ActorId.safeParse(expected).data !== caller.actor.id
    ? problem(c, "session-user-changed")
    : next();
};

async function identityOf(
  db: Queryable,
  kind: TokenBearer["actorKind"],
  id: string,
): Promise<Pick<Caller, "actor" | "owner"> | null> {
  if (kind === "agent") {
    const agent = await findAgent(db, id);
    return agent && { actor: agent, owner: false };
  }
  const row = await findUserRow(db, id);
  return row && { actor: toUser(row), owner: row.owner };
}

export async function callerOfBearer(
  db: Database,
  authorization: string,
  via: McpEndpoint | null,
  authority: WorkspaceAuthority,
): Promise<Caller | null> {
  const [, credential = ""] = /^Bearer +(\S+)$/i.exec(authorization) ?? [];
  const presented = parseTokenSecret(credential);
  if (!presented) return null;
  const useBearer = async (connection: Queryable): Promise<Caller | null> => {
    const bearer = await bearerOfToken(connection, presented, via);
    if (!bearer) return null;
    await markBearerUsed(connection, bearer);
    const identity = await identityOf(
      connection,
      bearer.actorKind,
      bearer.actorId,
    );
    if (!identity) return null;
    const held = scopesHeldBy(holderOf(identity.actor));
    const scopes = bearer.scopes.filter((scope) => held.has(scope));
    return {
      ...identity,
      authority: scopes.includes("admin") ? authority : "member",
      scopes: scopesForAuthority(new Set(scopes), authority),
      credential: credentialOf(bearer),
    };
  };
  return presented.family === "access" && via !== null
    ? db.transaction(useBearer)
    : useBearer(db);
}

async function callerOfSession(
  db: Database,
  sessionId: string,
  authority: WorkspaceAuthority,
): Promise<Caller | null> {
  const session = await userOfSession(db, sessionId);
  const identity = session
    ? await identityOf(db, "human", session.userId)
    : null;
  if (!session || !identity) return null;
  return {
    ...identity,
    authority,
    scopes: scopesForAuthority(
      scopesHeldBy(holderOf(identity.actor)),
      authority,
    ),
    credential: { kind: "session", sessionId, endsAt: session.endsAt },
  };
}

export function authorize(c: Context<AppEnv>, scope: Scope) {
  const caller = c.get("caller");
  if (!caller) return { denied: problem(c, "unauthenticated") } as const;
  if (!caller.scopes.has(scope))
    return { denied: problem(c, "forbidden") } as const;
  return { caller } as const;
}

export async function authorizeVisit(c: Context<AppEnv>, db: Database) {
  const auth = authorize(c, "read");
  if (!auth.caller) return auth;
  const visits = await visitsPublicTeams(db, auth.caller);
  return { caller: { ...auth.caller, visits } };
}

export function visiting<Auth extends { caller?: Caller }>(auth: Auth): Auth {
  if (!auth.caller) return auth;
  const visits = auth.caller.authority === "full";
  return { ...auth, caller: { ...auth.caller, visits } };
}

export function authorizeWrite(c: Context<AppEnv>, scope: Scope) {
  return visiting(authorize(c, scope));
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

export function authorizeVisibilityChange(c: Context<AppEnv>) {
  const auth = authorizeHuman(c, "tasks:write");
  if (!auth.caller || !comesThroughMcp(c)) return auth;
  return { denied: problem(c, "forbidden") } as const;
}

export async function authorizeHumanVisit(
  c: Context<AppEnv>,
  db: Database,
  scope: Scope,
) {
  const auth = authorizeHuman(c, scope);
  if (!auth.caller) return auth;
  const visits = await visitsPublicTeams(db, auth.caller);
  return { ...auth, caller: { ...auth.caller, visits } };
}

export function authorizeOwner(c: Context<AppEnv>) {
  const auth = authorizeHuman(c, "admin");
  if (auth.caller && !auth.caller.owner) {
    return { denied: problem(c, "workspace-owner-required") } as const;
  }
  return auth;
}

export async function holdScope(
  tx: Transaction,
  caller: Caller,
): Promise<Caller> {
  await lockUserAccount(tx, caller.actor.id, "share");
  const row = await findUserRow(tx, caller.actor.id);
  if (row?.role !== "admin" || row.deactivatedAt !== null) {
    throw new HTTPException(403);
  }
  return { ...caller, actor: toUser(row), owner: row.owner };
}

export class NotWorkspaceOwner extends HTTPException {}

export async function holdOwner(
  tx: Transaction,
  caller: Caller,
): Promise<Caller> {
  const held = await holdScope(tx, caller);
  if (!held.owner) throw new NotWorkspaceOwner(403);
  return held;
}

export function clientInfo(c: Context<AppEnv>): ClientInfo {
  return c.get("client");
}

export function authorizeSession(c: Context<AppEnv>, scope: Scope) {
  const caller = c.get("caller");
  if (!caller) return { denied: problem(c, "unauthenticated") } as const;
  if (caller.credential.kind !== "session") {
    return { denied: problem(c, "session-required") } as const;
  }
  const auth = authorizeHuman(c, scope);
  if (!auth.caller) return auth;
  return { ...auth, sessionId: caller.credential.sessionId } as const;
}

export function sessionHashOfCaller(c: Context<AppEnv>): string | null {
  const credential = c.get("caller")?.credential;
  return credential?.kind === "session"
    ? sessionHashOf(credential.sessionId)
    : null;
}

export function setSignInCookies(
  c: Context<AppEnv>,
  { sessionId, userId, browserToken }: StartedSession,
  publicUrl: URL,
): void {
  setCookie(c, sessionCookieName, sessionId, {
    httpOnly: true,
    secure: publicUrl.protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: sessionLifetimeDays * 24 * 60 * 60,
  });
  if (browserToken === null) return;
  setCookie(c, knownBrowserCookieName(userId), browserToken, {
    httpOnly: true,
    secure: publicUrl.protocol === "https:",
    sameSite: "Strict",
    path: "/api/v1/auth/login",
    maxAge: knownBrowserLifetimeDays * 24 * 60 * 60,
  });
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, sessionCookieName, { path: "/" });
}
