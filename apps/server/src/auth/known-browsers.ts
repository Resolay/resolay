import { and, asc, desc, eq, gt, inArray, type SQL, sql } from "drizzle-orm";
import type { Queryable, Transaction } from "../db/client.ts";
import { appUser, knownBrowser } from "../db/schema.ts";
import { randomUrlToken, sha256 } from "./secrets.ts";
import { lockAccountFailureLimit } from "./throttle.ts";

export const knownBrowserLifetimeDays = 90;
export const knownBrowsersPerAccount = 10;

export function knownBrowserCookieName(userId: string): string {
  return `resolay_browser_${userId}`;
}

export async function forgetKnownBrowsers(
  db: Queryable,
  forgotten: SQL,
): Promise<void> {
  await db
    .delete(knownBrowser)
    .where(
      inArray(
        knownBrowser.id,
        db
          .select({ id: knownBrowser.id })
          .from(knownBrowser)
          .where(forgotten)
          .orderBy(asc(knownBrowser.id))
          .for("update"),
      ),
    );
}

export async function issueKnownBrowser(
  tx: Transaction,
  userId: string,
  passwordSignIn: { sentCookie: string | undefined } | undefined,
): Promise<string | null> {
  const [account] = await tx
    .select({ passwordHash: appUser.passwordHash })
    .from(appUser)
    .where(eq(appUser.actorId, userId));
  if (!account?.passwordHash) return null;
  await lockAccountFailureLimit(tx, userId);
  const ofAccount = eq(knownBrowser.userId, userId);
  if (passwordSignIn?.sentCookie !== undefined) {
    await tx
      .delete(knownBrowser)
      .where(
        and(
          ofAccount,
          eq(knownBrowser.tokenHash, sha256(passwordSignIn.sentCookie)),
        ),
      );
  }
  const beyondNewest = await tx
    .select({ id: knownBrowser.id })
    .from(knownBrowser)
    .where(and(ofAccount, gt(knownBrowser.expiresAt, sql`now()`)))
    .orderBy(desc(knownBrowser.createdAt), desc(knownBrowser.id))
    .offset(knownBrowsersPerAccount - 1);
  if (beyondNewest.length > 0) {
    if (!passwordSignIn) return null;
    const oldest = beyondNewest.map((browser) => browser.id);
    await forgetKnownBrowsers(tx, inArray(knownBrowser.id, oldest));
  }
  const token = randomUrlToken();
  await tx.insert(knownBrowser).values({
    tokenHash: sha256(token),
    userId,
    expiresAt: sql`now() + make_interval(days => ${knownBrowserLifetimeDays})`,
  });
  return token;
}
