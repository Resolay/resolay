import { and, eq, gt, sql } from "drizzle-orm";
import { one, type Queryable, type Transaction } from "../db/client.ts";
import { lockUserAccount } from "../db/locks.ts";
import { actor, signInLink } from "../db/schema.ts";
import { type UserRow, usersQuery } from "../db/users.ts";
import type { AuditRecord } from "./audit.ts";
import { randomUrlToken, sha256 } from "./secrets.ts";
import type { ClientInfo } from "./sessions.ts";

export const signInLinkLifetimeMinutes = 5;
const expiresAt = sql`now() + make_interval(mins => ${signInLinkLifetimeMinutes})`;

export type SignInLinkRefusal = "expired" | "deactivated" | "not-admin";

export type SignInLinkUse =
  | { outcome: "unknown" }
  | { outcome: "refused"; userId: string; reason: SignInLinkRefusal }
  | { outcome: "accepted"; account: UserRow };

export function signInLinkAudit(
  used: SignInLinkUse,
  client: ClientInfo,
): AuditRecord {
  const via = { via: "sign-in-link" };
  switch (used.outcome) {
    case "unknown":
      return {
        action: "login",
        outcome: "failure",
        userId: null,
        client,
        detail: via,
      };
    case "refused":
      return {
        action: "login",
        outcome: used.reason === "expired" ? "failure" : "denied",
        userId: used.userId,
        client,
        detail: { ...via, reason: used.reason },
      };
    case "accepted":
      return {
        action: "login",
        outcome: "success",
        actorId: used.account.id,
        userId: used.account.id,
        client,
        detail: via,
      };
  }
}

export function signInLinkUrl(publicUrl: URL, token: string): string {
  return new URL(`/sign-in/link#token=${token}`, publicUrl).toString();
}

export function adminRefusal(
  account: Pick<UserRow, "role" | "deactivatedAt">,
): Exclude<SignInLinkRefusal, "expired"> | null {
  if (account.deactivatedAt !== null) return "deactivated";
  if (account.role !== "admin") return "not-admin";
  return null;
}

export async function issueSignInLink(
  db: Queryable,
  userId: string,
): Promise<string> {
  const token = randomUrlToken();
  const tokenHash = sha256(token);
  await db
    .insert(signInLink)
    .values({ userId, tokenHash, expiresAt })
    .onConflictDoUpdate({
      target: signInLink.userId,
      set: { tokenHash, createdAt: sql`now()`, expiresAt },
    });
  return token;
}

export async function signInLinkAdmin(
  db: Queryable,
  token: string,
): Promise<UserRow | null> {
  const [account] = await usersQuery(db)
    .innerJoin(signInLink, eq(signInLink.userId, actor.id))
    .where(
      and(
        eq(signInLink.tokenHash, sha256(token)),
        gt(signInLink.expiresAt, sql`now()`),
      ),
    );
  return account && adminRefusal(account) === null ? account : null;
}

export async function useSignInLink(
  tx: Transaction,
  token: string,
): Promise<SignInLinkUse> {
  const matchingToken = eq(signInLink.tokenHash, sha256(token));
  const [owner] = await tx
    .select({ userId: signInLink.userId })
    .from(signInLink)
    .where(matchingToken);
  if (!owner) return { outcome: "unknown" };
  await lockUserAccount(tx, owner.userId);
  const [link] = await tx
    .delete(signInLink)
    .where(and(matchingToken, eq(signInLink.userId, owner.userId)))
    .returning({
      userId: signInLink.userId,
      live: sql<boolean>`${signInLink.expiresAt} > statement_timestamp()`,
    });
  if (!link) return { outcome: "unknown" };
  if (!link.live) {
    return { outcome: "refused", userId: link.userId, reason: "expired" };
  }
  const account = one(await usersQuery(tx).where(eq(actor.id, link.userId)));
  const reason = adminRefusal(account);
  return reason === null
    ? { outcome: "accepted", account }
    : { outcome: "refused", userId: link.userId, reason };
}
