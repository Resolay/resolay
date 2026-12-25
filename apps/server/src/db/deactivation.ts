import type { Actor } from "@resolay/schema";
import { eq, sql } from "drizzle-orm";
import {
  endAgentGrants,
  type GrantEnding,
} from "../auth/oauth/grant-access.ts";
import { endAccessOf } from "../auth/sessions.ts";
import type { NewEvent } from "../events/log.ts";
import type { Transaction } from "./client.ts";
import { lockAccountForChange, lockMembershipsOf } from "./locks.ts";
import { actor, oauthGrant } from "./schema.ts";
import { returnDelegatedTasks } from "./tasks.ts";

export async function deactivateActor(
  tx: Transaction,
  target: Pick<Actor, "id" | "kind" | "handle">,
  ending: Omit<GrantEnding, "reason">,
): Promise<NewEvent[]> {
  await lockAccountForChange(tx, target.id, target.kind);
  await lockMembershipsOf(tx, target.id);
  await tx
    .update(actor)
    .set({ deactivatedAt: sql`coalesce(${actor.deactivatedAt}, now())` })
    .where(eq(actor.id, target.id));
  if (target.kind === "human") {
    await endAccessOf(tx, target.id, {
      ...ending,
      reason: "approver-deactivated",
    });
  } else {
    await endAgentGrants(tx, eq(oauthGrant.agentId, target.id), {
      ...ending,
      reason: "agent-deactivated",
    });
  }
  return returnDelegatedTasks(tx, [target], "deactivated", null);
}
