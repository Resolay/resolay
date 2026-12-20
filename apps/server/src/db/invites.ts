import { and, eq, gt, sql } from "drizzle-orm";
import type { Transaction } from "./client.ts";
import { invite } from "./schema.ts";

export async function inviteUnexpiredNow(
  tx: Transaction,
  inviteId: string,
): Promise<boolean> {
  const [unexpired] = await tx
    .select({ id: invite.id })
    .from(invite)
    .where(
      and(
        eq(invite.id, inviteId),
        gt(invite.expiresAt, sql`clock_timestamp()`),
      ),
    );
  return unexpired !== undefined;
}
