import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { one, type Queryable, type Transaction } from "../../db/client.ts";
import { ssoFlow } from "../../db/schema.ts";

export const SsoFlowId = z.uuid().brand<"SsoFlowId">();
export type SsoFlowId = z.infer<typeof SsoFlowId>;

export async function recordFlow(
  db: Queryable,
  providerId: string,
  lifetimeSeconds: number,
): Promise<SsoFlowId> {
  const { id } = one(
    await db
      .insert(ssoFlow)
      .values({
        providerId,
        expiresAt: sql`now() + make_interval(secs => ${lifetimeSeconds})`,
      })
      .returning({ id: ssoFlow.id }),
  );
  return SsoFlowId.parse(id);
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
        gt(ssoFlow.expiresAt, sql`now()`),
      ),
    )
    .returning({ id: ssoFlow.id });
  return consumed.length > 0;
}
