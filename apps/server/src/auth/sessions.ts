import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { actor, appUser, webSession } from "../db/schema.ts";
import { randomUrlToken, sha256 } from "./secrets.ts";

export const sessionLifetimeDays = 30;
const sessionLifetime = sql`make_interval(days => ${sessionLifetimeDays})`;
const renewOncePerDayBelow = sql`make_interval(days => ${sessionLifetimeDays - 1})`;

export type ClientInfo = { ip: string | null; userAgent: string | null };

export async function startSession(
  db: Queryable,
  userId: string,
  client: ClientInfo,
): Promise<string> {
  const sessionId = randomUrlToken();
  await db.insert(webSession).values({
    idHash: sha256(sessionId),
    userId,
    expiresAt: sql`now() + ${sessionLifetime}`,
    ip: client.ip,
    userAgent: client.userAgent,
  });
  return sessionId;
}

export async function endSession(
  db: Queryable,
  sessionId: string,
): Promise<void> {
  await db.delete(webSession).where(eq(webSession.idHash, sha256(sessionId)));
}

export async function endSessionsOf(
  db: Queryable,
  userId: string,
): Promise<void> {
  await db.delete(webSession).where(eq(webSession.userId, userId));
}

export async function userOfSession(
  db: Queryable,
  sessionId: string,
): Promise<string | null> {
  const idHash = sha256(sessionId);
  const [row] = await db
    .select({ userId: webSession.userId })
    .from(webSession)
    .innerJoin(appUser, eq(appUser.actorId, webSession.userId))
    .innerJoin(actor, eq(actor.id, appUser.actorId))
    .where(
      and(
        eq(webSession.idHash, idHash),
        gt(webSession.expiresAt, sql`now()`),
        isNull(actor.deactivatedAt),
      ),
    );
  if (!row) return null;
  await db
    .update(webSession)
    .set({ expiresAt: sql`now() + ${sessionLifetime}` })
    .where(
      and(
        eq(webSession.idHash, idHash),
        lt(webSession.expiresAt, sql`now() + ${renewOncePerDayBelow}`),
      ),
    );
  return row.userId;
}
