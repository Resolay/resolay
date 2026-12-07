import {
  AgentToken,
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
  sql,
} from "drizzle-orm";
import { one, type Queryable, type Transaction } from "../db/client.ts";
import { actor, apiToken } from "../db/schema.ts";
import { base62Length, randomBase62, sha256 } from "./secrets.ts";

export const personalTokenPrefix = "rsp_";
export const accessTokenPrefix = "rso_";
export const clientSecretPrefix = "rss_";

export const accessTokenLifetimeDays = 30;
export const liveTokensPerAgent = 1000;

export type TokenKind = "human" | "agent";

const prefixOf: Record<TokenKind, string> = {
  human: personalTokenPrefix,
  agent: accessTokenPrefix,
};
const tokenKinds = Object.keys(prefixOf) as TokenKind[];

const displayedSecretCharacters = 8;
const lastUsedResolutionMinutes = 1;
const secretBody = new RegExp(`^[0-9A-Za-z]{${base62Length}}$`);

export type TokenSecret = string & { readonly __brand: "TokenSecret" };

export type PresentedToken = { kind: TokenKind; secret: TokenSecret };

export type ClientSecret = string & { readonly __brand: "ClientSecret" };

export function parseTokenSecret(value: string): PresentedToken | null {
  const kind = tokenKinds.find(
    (candidate) =>
      value.startsWith(prefixOf[candidate]) &&
      secretBody.test(value.slice(prefixOf[candidate].length)),
  );
  return kind ? { kind, secret: value as TokenSecret } : null;
}

export function newTokenSecret(kind: TokenKind): TokenSecret {
  return `${prefixOf[kind]}${randomBase62()}` as TokenSecret;
}

export function displayPrefix({ kind, secret }: PresentedToken): string {
  return secret.slice(0, prefixOf[kind].length + displayedSecretCharacters);
}

export function newClientSecret(): { secret: ClientSecret; hash: Buffer } {
  const secret = `${clientSecretPrefix}${randomBase62()}` as ClientSecret;
  return { secret, hash: sha256(secret) };
}

function freshToken(kind: TokenKind) {
  const presented = { kind, secret: newTokenSecret(kind) };
  return {
    secret: presented.secret,
    stored: {
      kind,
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
  const { secret, stored } = freshToken("human");
  const row = one(
    await db
      .insert(apiToken)
      .values({
        ...stored,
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
  const { secret, stored } = freshToken("agent");
  const { expiresIn } = one(
    await tx
      .insert(apiToken)
      .values({
        ...stored,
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
  if (presented?.kind !== "agent") return;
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
        isNull(apiToken.revokedAt),
      ),
    )
    .returning({ id: apiToken.id });
  return revoked.length > 0;
}

export async function actorOfToken(
  db: Queryable,
  { kind, secret }: PresentedToken,
): Promise<{ actorId: string; scopes: Scope[] } | null> {
  const [row] = await db
    .select({
      id: apiToken.id,
      actorId: apiToken.actorId,
      scopes: apiToken.scopes,
    })
    .from(apiToken)
    .innerJoin(actor, eq(actor.id, apiToken.actorId))
    .where(
      and(
        eq(apiToken.hash, sha256(secret)),
        eq(apiToken.kind, kind),
        activeToken,
        isNull(actor.deactivatedAt),
      ),
    );
  if (!row) return null;
  await db
    .update(apiToken)
    .set({ lastUsedAt: sql`now()` })
    .where(
      and(
        eq(apiToken.id, row.id),
        or(
          isNull(apiToken.lastUsedAt),
          sql`${apiToken.lastUsedAt} < now() - make_interval(mins => ${lastUsedResolutionMinutes})`,
        ),
      ),
    );
  return { actorId: row.actorId, scopes: row.scopes };
}
