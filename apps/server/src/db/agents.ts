import { Agent, type CreateAgent } from "@resolay/schema";
import { eq } from "drizzle-orm";
import { isUniqueViolation, one, type Queryable } from "./client.ts";
import { actor, agent, uniqueConstraint } from "./schema.ts";

const agentColumns = {
  id: actor.id,
  handle: actor.handle,
  displayName: actor.displayName,
  description: agent.description,
  ownerId: agent.ownerId,
  createdAt: actor.createdAt,
  deactivatedAt: actor.deactivatedAt,
};

type AgentRow = {
  id: string;
  handle: string;
  displayName: string;
  description: string;
  ownerId: string;
  createdAt: Date;
  deactivatedAt: Date | null;
};

export function toAgent(row: AgentRow): Agent {
  return Agent.parse({
    ...row,
    kind: "agent",
    createdAt: row.createdAt.toISOString(),
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
  });
}

export function agentsQuery(db: Queryable) {
  return db
    .select(agentColumns)
    .from(agent)
    .innerJoin(actor, eq(actor.id, agent.actorId));
}

export async function findAgent(
  db: Queryable,
  id: string,
): Promise<Agent | null> {
  const [row] = await agentsQuery(db).where(eq(agent.actorId, id));
  return row ? toAgent(row) : null;
}

export async function createAgent(
  db: Queryable,
  ownerId: string,
  request: CreateAgent,
): Promise<Agent | "handle-taken"> {
  try {
    return await db.transaction(async (tx) => {
      const { id } = one(
        await tx
          .insert(actor)
          .values({
            kind: "agent",
            handle: request.handle,
            displayName: request.displayName,
          })
          .returning({ id: actor.id }),
      );
      await tx
        .insert(agent)
        .values({ actorId: id, ownerId, description: request.description });
      return toAgent(one(await agentsQuery(tx).where(eq(actor.id, id))));
    });
  } catch (error) {
    if (isUniqueViolation(error, uniqueConstraint.actorHandle)) {
      return "handle-taken";
    }
    throw error;
  }
}
