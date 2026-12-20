import type { Actor } from "@resolay/schema";
import { eq, sql } from "drizzle-orm";
import { endAccessOf } from "../auth/sessions.ts";
import type { NewEvent } from "../events/log.ts";
import type { Transaction } from "./client.ts";
import { lockMembershipsOf, lockUserAccount } from "./locks.ts";
import { actor } from "./schema.ts";
import { returnDelegatedTasks } from "./tasks.ts";

export async function deactivateActor(
  tx: Transaction,
  target: Pick<Actor, "id" | "kind" | "handle">,
): Promise<NewEvent[]> {
  if (target.kind === "human") await lockUserAccount(tx, target.id, "change");
  await lockMembershipsOf(tx, target.id);
  await tx
    .update(actor)
    .set({ deactivatedAt: sql`coalesce(${actor.deactivatedAt}, now())` })
    .where(eq(actor.id, target.id));
  if (target.kind === "human") await endAccessOf(tx, target.id);
  return returnDelegatedTasks(tx, target, "deactivated", null);
}
