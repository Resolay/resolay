import {
  AgentToken,
  accessOf,
  type McpEndpoint,
  PersonalAccessToken,
  type Scope,
  type TokenId,
} from "@resolay/schema";
import {
  and,
  arrayContained,
  arrayContains,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  not,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { one, type Queryable, type Transaction } from "../db/client.ts";
import {
  actor,
  apiToken,
  type EventConnection,
  oauthClient,
  oauthGrant,
} from "../db/schema.ts";
import { type Access, capAccess, tokenScopesOf } from "./oauth/access.ts";
import { allowedClientMaximum, readOAuthClientPolicy } from "./oauth/policy.ts";
import { base62Length, randomBase62, sha256 } from "./secrets.ts";

export const personalTokenPrefix = "rsp_";
export const accessTokenPrefix = "rso_";
export const clientSecretPrefix = "rss_";
const refreshTokenPrefix = "rsr_";

export const accessTokenLifetimeDays = 30;
export const liveTokensPerAgent = 1000;

export type TokenFamily = "personal" | "access";

const prefixOf: Record<TokenFamily, string> = {
  personal: personalTokenPrefix,
  access: accessTokenPrefix,
};
const tokenFamilies = Object.keys(prefixOf) as TokenFamily[];

const displayedSecretCharacters = 8;
const lastUsedResolutionMinutes = 1;
const secretBody = new RegExp(`^[0-9A-Za-z]{${base62Length}}$`);

export type TokenSecret = string & { readonly __brand: "TokenSecret" };

export type PresentedToken = { family: TokenFamily; secret: TokenSecret };

export type ClientSecret = string & { readonly __brand: "ClientSecret" };

export type RefreshToken = string & { readonly __brand: "RefreshToken" };

export type TokenBearer = {
  id: string;
  actorId: string;
  actorKind: TokenRow["kind"];
  scopes: Scope[];
} & (
  | { kind: "personal" }
  | { kind: "agent" }
  | {
      kind: "oauth";
      connection: EventConnection;
      endpoint: McpEndpoint;
      maximumAccess: Access;
    }
);

export function parseTokenSecret(value: string): PresentedToken | null {
  const family = tokenFamilies.find(
    (candidate) =>
      value.startsWith(prefixOf[candidate]) &&
      secretBody.test(value.slice(prefixOf[candidate].length)),
  );
  return family ? { family, secret: value as TokenSecret } : null;
}

export function newTokenSecret(family: TokenFamily): TokenSecret {
  return `${prefixOf[family]}${randomBase62()}` as TokenSecret;
}

export function displayPrefix({ family, secret }: PresentedToken): string {
  return secret.slice(0, prefixOf[family].length + displayedSecretCharacters);
}

export function newClientSecret(): { secret: ClientSecret; hash: Buffer } {
  const secret = `${clientSecretPrefix}${randomBase62()}` as ClientSecret;
  return { secret, hash: sha256(secret) };
}

export function newRefreshToken(): { secret: RefreshToken; hash: Buffer } {
  const secret = `${refreshTokenPrefix}${randomBase62()}` as RefreshToken;
  return { secret, hash: sha256(secret) };
}

export function freshToken(family: TokenFamily) {
  const presented = { family, secret: newTokenSecret(family) };
  return {
    secret: presented.secret,
    stored: {
      prefix: displayPrefix(presented),
      hash: sha256(presented.secret),
    },
  };
}

type TokenRow = typeof apiToken.$inferSelect;

function instantsOf(row: TokenRow) {
  return {
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  };
}

export function toPersonalAccessToken(row: TokenRow): PersonalAccessToken {
  return PersonalAccessToken.parse({ ...row, ...instantsOf(row) });
}

export function toAgentToken(row: TokenRow): AgentToken {
  return AgentToken.parse({ ...row, ...instantsOf(row) });
}

const activeToken = and(
  isNull(apiToken.revokedAt),
  or(isNull(apiToken.expiresAt), gt(apiToken.expiresAt, sql`now()`)),
);

function liveAccessTokensOf(agentId: string): SQL | undefined {
  return and(
    eq(apiToken.actorId, agentId),
    eq(apiToken.kind, "agent"),
    isNull(apiToken.grantId),
    activeToken,
  );
}

export function activeTokensOf(
  db: Queryable,
  actorId: string,
  { after, limit }: { after: string | null; limit: number },
): Promise<TokenRow[]> {
  return db
    .select()
    .from(apiToken)
    .where(
      and(
        eq(apiToken.actorId, actorId),
        isNull(apiToken.grantId),
        activeToken,
        after ? gt(apiToken.id, after) : undefined,
      ),
    )
    .orderBy(asc(apiToken.id))
    .limit(limit + 1);
}

export async function createPersonalToken(
  db: Queryable,
  userId: string,
  request: { name: string; scopes: Scope[]; expiresInDays: number | null },
): Promise<PersonalAccessToken & { secret: TokenSecret }> {
  const { secret, stored } = freshToken("personal");
  const row = one(
    await db
      .insert(apiToken)
      .values({
        ...stored,
        kind: "human",
        actorId: userId,
        name: request.name,
        scopes: request.scopes,
        expiresAt:
          request.expiresInDays === null
            ? null
            : sql`now() + make_interval(days => ${request.expiresInDays})`,
      })
      .returning(),
  );
  return { ...toPersonalAccessToken(row), secret };
}

export async function issueAccessToken(
  tx: Transaction,
  agentId: string,
  scopes: Scope[],
): Promise<{ secret: TokenSecret; expiresIn: number }> {
  await tx
    .update(apiToken)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        liveAccessTokensOf(agentId),
        or(
          not(arrayContains(apiToken.scopes, scopes)),
          not(arrayContained(apiToken.scopes, scopes)),
        ),
      ),
    );
  const beyondTheMostRecentlyUsed = tx
    .select({ id: apiToken.id })
    .from(apiToken)
    .where(liveAccessTokensOf(agentId))
    .orderBy(
      desc(sql`coalesce(${apiToken.lastUsedAt}, ${apiToken.createdAt})`),
      desc(apiToken.createdAt),
      desc(apiToken.id),
    )
    .offset(liveTokensPerAgent - 1);
  await tx
    .update(apiToken)
    .set({ revokedAt: sql`now()` })
    .where(inArray(apiToken.id, beyondTheMostRecentlyUsed));
  const { secret, stored } = freshToken("access");
  const { expiresIn } = one(
    await tx
      .insert(apiToken)
      .values({
        ...stored,
        kind: "agent",
        actorId: agentId,
        scopes,
        expiresAt: sql`now() + make_interval(days => ${accessTokenLifetimeDays})`,
      })
      .returning({
        expiresIn: sql<number>`extract(epoch FROM ${apiToken.expiresAt} - now())::int`,
      }),
  );
  return { secret, expiresIn };
}

export async function revokeAccessToken(
  db: Queryable,
  agentId: string,
  value: string,
): Promise<void> {
  const presented = parseTokenSecret(value);
  if (presented?.family !== "access") return;
  await db
    .update(apiToken)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        liveAccessTokensOf(agentId),
        eq(apiToken.hash, sha256(presented.secret)),
      ),
    );
}

export async function revokeAccessTokensOf(
  db: Queryable,
  agentId: string,
): Promise<void> {
  await db
    .update(apiToken)
    .set({ revokedAt: sql`now()` })
    .where(liveAccessTokensOf(agentId));
}

export async function revokeToken(
  db: Queryable,
  actorId: string,
  id: TokenId,
): Promise<boolean> {
  const revoked = await db
    .update(apiToken)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(apiToken.id, id),
        eq(apiToken.actorId, actorId),
        isNull(apiToken.grantId),
        isNull(apiToken.revokedAt),
      ),
    )
    .returning({ id: apiToken.id });
  return revoked.length > 0;
}

function presentedAs(
  family: TokenFamily,
  via: McpEndpoint | null,
): SQL | undefined {
  switch (family) {
    case "personal":
      return and(eq(apiToken.kind, "human"), isNull(apiToken.grantId));
    case "access":
      return or(
        and(eq(apiToken.kind, "agent"), isNull(apiToken.grantId)),
        via === null ? undefined : eq(oauthGrant.resource, via),
      );
  }
}

function notUsedLately(lastUsedAt: SQLWrapper): SQL | undefined {
  return or(
    isNull(lastUsedAt),
    sql`${lastUsedAt} < now() - make_interval(mins => ${lastUsedResolutionMinutes})`,
  );
}

export async function bearerOfToken(
  db: Queryable,
  { family, secret }: PresentedToken,
  via: McpEndpoint | null,
): Promise<TokenBearer | null> {
  const token = () =>
    db
      .select({
        id: apiToken.id,
        actorId: apiToken.actorId,
        actorKind: apiToken.kind,
        scopes: apiToken.scopes,
        grant: {
          id: oauthGrant.id,
          approvedBy: oauthGrant.userId,
          agentId: oauthGrant.agentId,
          endpoint: oauthGrant.resource,
          clientId: oauthGrant.clientId,
          redirectUri: oauthGrant.redirectUri,
          scopes: oauthGrant.scopes,
        },
      })
      .from(apiToken)
      .innerJoin(actor, eq(actor.id, apiToken.actorId))
      .leftJoin(oauthGrant, eq(oauthGrant.id, apiToken.grantId))
      .where(
        and(
          eq(apiToken.hash, sha256(secret)),
          presentedAs(family, via),
          activeToken,
          isNull(actor.deactivatedAt),
        ),
      );
  const [row] = await token();
  if (!row) return null;
  const { grant, ...bearer } = row;
  if (!grant)
    return { ...bearer, kind: family === "personal" ? "personal" : "agent" };
  const policy = await readOAuthClientPolicy(db, { lock: "share" });
  const [held] = await db
    .select({ id: oauthGrant.id })
    .from(oauthGrant)
    .where(eq(oauthGrant.id, grant.id))
    .for("update");
  if (!held) return null;
  const [client] = await db
    .select({
      id: oauthClient.id,
      name: oauthClient.name,
      registration: oauthClient.registration,
      maximumAccess: oauthClient.maximumAccess,
      disabled: sql<boolean>`${oauthClient.disabledAt} IS NOT NULL`,
    })
    .from(oauthClient)
    .where(eq(oauthClient.id, grant.clientId))
    .for("share");
  if (!client) return null;
  const [current] = await token();
  if (!current?.grant) return null;
  const maximum = await allowedClientMaximum(
    db,
    client,
    current.grant.redirectUri,
    policy,
  );
  if (maximum === null) return null;
  const granted =
    tokenScopesOf[capAccess(accessOf(current.grant.scopes), maximum)];
  return {
    id: current.id,
    actorId: current.actorId,
    actorKind: current.actorKind,
    scopes: current.scopes.filter((scope) => granted.includes(scope)),
    kind: "oauth",
    connection: {
      grantId: current.grant.id,
      approvedBy: current.grant.approvedBy,
      ...(current.grant.agentId && { agentId: current.grant.agentId }),
      clientId: client.id,
      clientName: client.name,
    },
    endpoint: current.grant.endpoint,
    maximumAccess: maximum,
  };
}

export async function markBearerUsed(
  db: Queryable,
  bearer: TokenBearer,
): Promise<void> {
  if (bearer.kind === "oauth") {
    await db
      .update(oauthGrant)
      .set({ lastUsedAt: sql`now()` })
      .where(
        and(
          eq(oauthGrant.id, bearer.connection.grantId),
          notUsedLately(oauthGrant.lastUsedAt),
        ),
      );
  }
  await db
    .update(apiToken)
    .set({ lastUsedAt: sql`now()` })
    .where(and(eq(apiToken.id, bearer.id), notUsedLately(apiToken.lastUsedAt)));
}
