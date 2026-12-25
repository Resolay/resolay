import {
  and,
  asc,
  count,
  countDistinct,
  eq,
  gt,
  inArray,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { one, type Queryable, type Transaction } from "../db/client.ts";
import {
  type AccountLock,
  lockOAuthGrantsOf,
  lockUserAccount,
} from "../db/locks.ts";
import {
  actor,
  apiToken,
  appUser,
  knownBrowser,
  oauthGrant,
  pushSubscription,
  type sessionOrigins,
  webSession,
} from "../db/schema.ts";
import { forgetKnownBrowsers, issueKnownBrowser } from "./known-browsers.ts";
import { endAgentGrants, type GrantEnding } from "./oauth/grant-access.ts";
import { randomUrlToken, sha256 } from "./secrets.ts";

export const sessionLifetimeDays = 30;
const afterSessionLifetime = sql`now() + make_interval(days => ${sessionLifetimeDays})`;
const sessionEnd =
  sql`least(${webSession.expiresAt}, ${webSession.endsAt})`.mapWith(
    webSession.endsAt,
  );

export const liveSession = gt(sessionEnd, sql`now()`);

export const endedWithPasswordSignIn = or(
  isNull(webSession.openedWith),
  eq(webSession.openedWith, "password"),
);

export type ClientInfo = { ip: string | null; userAgent: string | null };

export type StartedSession = {
  sessionId: string;
  userId: string;
  browserToken: string | null;
};

export async function startSession(
  tx: Transaction,
  userId: string,
  client: ClientInfo,
  openedWith: (typeof sessionOrigins)[number],
  replaced: string | null,
  passwordSignIn?: { sentCookie: string | undefined },
): Promise<StartedSession> {
  await lockUserAccount(tx, userId, "share");
  const [active] = await tx
    .select({ passwordHash: appUser.passwordHash })
    .from(actor)
    .leftJoin(appUser, eq(appUser.actorId, actor.id))
    .where(and(eq(actor.id, userId), isNull(actor.deactivatedAt)));
  if (!active) throw new Error("A session requires an active account");
  const browserToken = active.passwordHash
    ? await issueKnownBrowser(tx, userId, active.passwordHash, passwordSignIn)
    : null;
  const sessionId = randomUrlToken();
  const idHash = sha256(sessionId);
  await tx.insert(webSession).values({
    idHash,
    userId,
    expiresAt: afterSessionLifetime,
    endsAt: afterSessionLifetime,
    ip: client.ip,
    userAgent: client.userAgent,
    openedWith,
  });
  if (replaced !== null) {
    const replacedHash = Buffer.from(replaced, "base64url");
    const [held] = await tx
      .select({ userId: webSession.userId })
      .from(webSession)
      .where(eq(webSession.idHash, replacedHash))
      .for("update");
    if (held?.userId === userId) {
      await tx
        .update(pushSubscription)
        .set({ sessionIdHash: idHash })
        .where(eq(pushSubscription.sessionIdHash, replacedHash));
    }
    await tx.delete(webSession).where(eq(webSession.idHash, replacedHash));
  }
  return { sessionId, userId, browserToken };
}

export async function endSession(
  db: Queryable,
  sessionId: string,
): Promise<boolean> {
  const ended = await db
    .delete(webSession)
    .where(eq(webSession.idHash, sha256(sessionId)))
    .returning({ idHash: webSession.idHash });
  return ended.length > 0;
}

export async function endSessions(
  db: Queryable,
  which: SQL | undefined,
): Promise<number> {
  const ended = db.$with("ended").as(
    db
      .delete(webSession)
      .where(
        inArray(
          webSession.idHash,
          db
            .select({ idHash: webSession.idHash })
            .from(webSession)
            .where(which)
            .orderBy(asc(webSession.idHash))
            .for("update"),
        ),
      )
      .returning({ live: sql<boolean>`${liveSession}`.as("live") }),
  );
  const { live } = one(
    await db
      .with(ended)
      .select({ live: count() })
      .from(ended)
      .where(eq(ended.live, true)),
  );
  return live;
}

export async function passwordSessionsOf(
  db: Queryable,
  sessionId: string | null,
) {
  const yours = sessionId === null ? null : sha256(sessionId);
  return one(
    await db
      .select({
        sessions: count(),
        people: countDistinct(webSession.userId),
        includesYours: sql<boolean>`coalesce(bool_or(${webSession.idHash} = ${yours}), false)`,
      })
      .from(webSession)
      .where(and(liveSession, endedWithPasswordSignIn)),
  );
}

export async function endAccessOf(
  tx: Transaction,
  userId: string,
  ending: GrantEnding,
): Promise<void> {
  await endSessions(tx, eq(webSession.userId, userId));
  await forgetKnownBrowsers(tx, eq(knownBrowser.userId, userId));
  await lockOAuthGrantsOf(tx, userId);
  await endAgentGrants(tx, eq(oauthGrant.userId, userId), ending);
  await tx.delete(oauthGrant).where(eq(oauthGrant.userId, userId));
  await tx
    .update(apiToken)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(apiToken.actorId, userId), isNull(apiToken.revokedAt)));
}

export function sessionHashOf(sessionId: string): string {
  return sha256(sessionId).toString("base64url");
}

function sessionHeldBy(db: Queryable, sessionHash: string, userId: string) {
  return db
    .select({ endsAt: sessionEnd })
    .from(webSession)
    .innerJoin(actor, eq(actor.id, webSession.userId))
    .where(
      and(
        eq(webSession.idHash, Buffer.from(sessionHash, "base64url")),
        eq(webSession.userId, userId),
        gt(sessionEnd, sql`clock_timestamp()`),
        isNull(actor.deactivatedAt),
      ),
    );
}

export async function sessionIsHeldBy(
  db: Queryable,
  sessionHash: string,
  userId: string,
): Promise<boolean> {
  const [row] = await sessionHeldBy(db, sessionHash, userId);
  return row !== undefined;
}

export async function holdSessionOf(
  tx: Transaction,
  sessionHash: string,
  userId: string,
): Promise<Date | null> {
  const [row] = await sessionHeldBy(tx, sessionHash, userId).for("share", {
    of: webSession,
  });
  return row?.endsAt ?? null;
}

export async function holdSessionAndAccount(
  tx: Transaction,
  userId: string,
  sessionId: string,
  mode: AccountLock,
): Promise<boolean> {
  await lockUserAccount(tx, userId, mode);
  return (await holdSessionOf(tx, sessionHashOf(sessionId), userId)) !== null;
}

export async function userOfSession(
  db: Queryable,
  sessionId: string,
): Promise<{ userId: string; endsAt: Date } | null> {
  const [row] = await db
    .select({
      userId: webSession.userId,
      endsAt: sessionEnd,
    })
    .from(webSession)
    .innerJoin(appUser, eq(appUser.actorId, webSession.userId))
    .innerJoin(actor, eq(actor.id, appUser.actorId))
    .where(
      and(
        eq(webSession.idHash, sha256(sessionId)),
        liveSession,
        isNull(actor.deactivatedAt),
      ),
    );
  return row ?? null;
}
