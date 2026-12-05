import { PersonalAccessToken, type Scope } from "@resolay/schema";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { actor, apiToken } from "../db/schema.ts";
import { base62Length, randomBase62, sha256 } from "./secrets.ts";

export const personalTokenPrefix = "ent_pat_";
const displayedSecretCharacters = 8;
const lastUsedResolutionMinutes = 1;
const personalTokenPattern = new RegExp(
  `^${personalTokenPrefix}[0-9A-Za-z]{${base62Length}}$`,
);

export type PersonalTokenSecret = string & { readonly __brand: "PatSecret" };

export function parsePersonalTokenSecret(
  value: string,
): PersonalTokenSecret | null {
  return personalTokenPattern.test(value)
    ? (value as PersonalTokenSecret)
    : null;
}

export function newPersonalTokenSecret(): PersonalTokenSecret {
  return `${personalTokenPrefix}${randomBase62()}` as PersonalTokenSecret;
}

export function displayPrefix(secret: PersonalTokenSecret): string {
  return secret.slice(
    0,
    personalTokenPrefix.length + displayedSecretCharacters,
  );
}

export type TokenRow = typeof apiToken.$inferSelect;

export function toPersonalAccessToken(row: TokenRow): PersonalAccessToken {
  return PersonalAccessToken.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  });
}

export const activeToken = or(
  isNull(apiToken.expiresAt),
  gt(apiToken.expiresAt, sql`now()`),
);

export async function actorOfToken(
  db: Queryable,
  secret: PersonalTokenSecret,
): Promise<{ actorId: string; scopes: Scope[] } | null> {
  const hash = sha256(secret);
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
        eq(apiToken.hash, hash),
        isNull(apiToken.revokedAt),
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
