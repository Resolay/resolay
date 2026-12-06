import { AgentToken, type Scope, type TokenId } from "@resolay/schema";
import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { one, type Queryable } from "../db/client.ts";
import { actor, apiToken } from "../db/schema.ts";
import { base62Length, randomBase62, sha256 } from "./secrets.ts";

export const personalTokenPrefix = "rsp_";
export const agentTokenPrefix = "rsa_";

export type TokenKind = "human" | "agent";

const prefixOf: Record<TokenKind, string> = {
  human: personalTokenPrefix,
  agent: agentTokenPrefix,
};
const tokenKinds = Object.keys(prefixOf) as TokenKind[];

const displayedSecretCharacters = 8;
const lastUsedResolutionMinutes = 1;
const secretBody = new RegExp(`^[0-9A-Za-z]{${base62Length}}$`);

export type TokenSecret = string & { readonly __brand: "TokenSecret" };

export type PresentedToken = { kind: TokenKind; secret: TokenSecret };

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

type TokenRow = typeof apiToken.$inferSelect;

export function toAccessToken(row: TokenRow): AgentToken {
  return AgentToken.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  });
}

const activeToken = and(
  isNull(apiToken.revokedAt),
  or(isNull(apiToken.expiresAt), gt(apiToken.expiresAt, sql`now()`)),
);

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

export async function createToken(
  db: Queryable,
  owner: { id: string; kind: TokenKind },
  request: { name: string; scopes: Scope[]; expiresInDays: number | null },
): Promise<AgentToken & { secret: TokenSecret }> {
  const presented = { kind: owner.kind, secret: newTokenSecret(owner.kind) };
  const row = one(
    await db
      .insert(apiToken)
      .values({
        actorId: owner.id,
        kind: owner.kind,
        name: request.name,
        prefix: displayPrefix(presented),
        hash: sha256(presented.secret),
        scopes: request.scopes,
        expiresAt:
          request.expiresInDays === null
            ? null
            : sql`now() + make_interval(days => ${request.expiresInDays})`,
      })
      .returning(),
  );
  return { ...toAccessToken(row), secret: presented.secret };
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
