import type { Email } from "@resolay/schema";
import { and, asc, desc, eq, gt, inArray, type SQL, sql } from "drizzle-orm";
import type { Queryable, Transaction } from "../db/client.ts";
import { appUser, knownBrowser } from "../db/schema.ts";
import { lockWindowKey } from "../db/sliding-window.ts";
import { randomUrlToken, sha256 } from "./secrets.ts";
import { lockAccountFailureLimit } from "./throttle.ts";

export const knownBrowserLifetimeDays = 90;
export const knownBrowsersPerAccount = 10;
export const knownBrowserFailuresInAll = 100;

export function knownBrowserCookieName(userId: string): string {
  return `resolay_browser_${userId}`;
}

function knownBrowserHash(token: string, passwordHash: string): Buffer {
  return sha256(`${token}.${passwordHash}`);
}

export async function lockKnownBrowser(
  tx: Transaction,
  email: Email,
  sentCookie: (userId: string) => string | undefined,
): Promise<string | undefined> {
  const [account] = await tx
    .select({ id: appUser.actorId, passwordHash: appUser.passwordHash })
    .from(appUser)
    .where(eq(appUser.email, email));
  const token = account && sentCookie(account.id);
  if (!account?.passwordHash || !token) return undefined;
  const tokenHash = knownBrowserHash(token, account.passwordHash);
  await lockWindowKey(tx, `known-browser:${tokenHash.toString("hex")}`);
  const [known] = await tx
    .select({ id: knownBrowser.id })
    .from(knownBrowser)
    .where(
      and(
        eq(knownBrowser.tokenHash, tokenHash),
        eq(knownBrowser.userId, account.id),
        gt(knownBrowser.expiresAt, sql`now()`),
      ),
    );
  return known?.id;
}

export async function countKnownBrowserFailure(
  tx: Transaction,
  id: string,
): Promise<void> {
  const [counted] = await tx
    .update(knownBrowser)
    .set({ failures: sql`${knownBrowser.failures} + 1` })
    .where(eq(knownBrowser.id, id))
    .returning({ failures: knownBrowser.failures });
  if (counted && counted.failures >= knownBrowserFailuresInAll) {
    await tx.delete(knownBrowser).where(eq(knownBrowser.id, id));
  }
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
  passwordHash: string,
  passwordSignIn: { sentCookie: string | undefined } | undefined,
): Promise<string | null> {
  await lockAccountFailureLimit(tx, userId);
  const ofAccount = eq(knownBrowser.userId, userId);
  if (passwordSignIn?.sentCookie !== undefined) {
    await tx
      .delete(knownBrowser)
      .where(
        and(
          ofAccount,
          eq(
            knownBrowser.tokenHash,
            knownBrowserHash(passwordSignIn.sentCookie, passwordHash),
          ),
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
    tokenHash: knownBrowserHash(token, passwordHash),
    userId,
    expiresAt: sql`now() + make_interval(days => ${knownBrowserLifetimeDays})`,
  });
  return token;
}
