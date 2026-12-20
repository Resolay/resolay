import type { IdentityProviderId } from "@resolay/schema";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type Database,
  one,
  type Queryable,
  type Transaction,
} from "../../db/client.ts";
import { ssoFlow } from "../../db/schema.ts";
import { holdProvider } from "./providers.ts";

export const SsoFlowId = z.uuid().brand<"SsoFlowId">();
export type SsoFlowId = z.infer<typeof SsoFlowId>;

export function recordFlow(
  db: Database,
  providerId: IdentityProviderId,
  lifetimeSeconds: number,
): Promise<SsoFlowId | null> {
  return db.transaction(async (tx) => {
    if (!(await holdProvider(tx, providerId))) return null;
    const { id } = one(
      await tx
        .insert(ssoFlow)
        .values({
          providerId,
          expiresAt: sql`now() + make_interval(secs => ${lifetimeSeconds})`,
        })
        .returning({ id: ssoFlow.id }),
    );
    return SsoFlowId.parse(id);
  });
}

export async function discardFlow(
  db: Queryable,
  flowId: SsoFlowId,
): Promise<void> {
  await db.delete(ssoFlow).where(eq(ssoFlow.id, flowId));
}

export async function consumeFlow(
  tx: Transaction,
  flowId: SsoFlowId,
  providerId: string,
): Promise<boolean> {
  const consumed = await tx
    .delete(ssoFlow)
    .where(
      and(
        eq(ssoFlow.id, flowId),
        eq(ssoFlow.providerId, providerId),
        gt(ssoFlow.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: ssoFlow.id });
  return consumed.length > 0;
}
