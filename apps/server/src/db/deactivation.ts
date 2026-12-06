import { asc, eq, sql } from "drizzle-orm";
import { endAccessOf } from "../auth/sessions.ts";
import type { NewEvent } from "../events/log.ts";
import type { Transaction } from "./client.ts";
import { actor, projectMember } from "./schema.ts";
import { returnDelegatedTasks } from "./tasks.ts";

export async function deactivateActor(
  tx: Transaction,
  target: { id: string; handle: string },
): Promise<NewEvent[]> {
  await tx
    .select({ projectId: projectMember.projectId })
    .from(projectMember)
    .where(eq(projectMember.actorId, target.id))
    .orderBy(asc(projectMember.projectId))
    .for("update");
  await tx
    .update(actor)
    .set({ deactivatedAt: sql`coalesce(${actor.deactivatedAt}, now())` })
    .where(eq(actor.id, target.id));
  await endAccessOf(tx, target.id);
  return returnDelegatedTasks(tx, target, "deactivated", null);
}
