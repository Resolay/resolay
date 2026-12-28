import { randomBytes } from "node:crypto";
import {
  Agent,
  type AgentClientSecret,
  type CreateAgent,
  OAuthConsentAgent,
  type ProjectId,
} from "@resolay/schema";
import {
  and,
  asc,
  eq,
  isNull,
  not,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import {
  type ClientSecret,
  newClientSecret,
  revokeAccessTokensOf,
} from "../auth/tokens.ts";
import {
  isUniqueViolation,
  one,
  type Queryable,
  type Transaction,
} from "./client.ts";
import { holdStoredMembership } from "./held-teams.ts";
import { lockAccountForChange } from "./locks.ts";
import {
  accountOf,
  reachesStoredPrivateTeam,
  type TeamReader,
} from "./projects.ts";
import {
  activeProject,
  actor,
  agent,
  appUser,
  project,
  projectMember,
  uniqueConstraint,
} from "./schema.ts";

const agentColumns = {
  id: actor.id,
  handle: actor.handle,
  displayName: actor.displayName,
  description: agent.description,
  ownerId: agent.ownerId,
  clientId: agent.clientId,
  clientSecretCreatedAt: agent.clientSecretCreatedAt,
  createdAt: actor.createdAt,
  deactivatedAt: actor.deactivatedAt,
};

type AgentRow = {
  id: string;
  handle: string;
  displayName: string;
  description: string;
  ownerId: string;
  clientId: string;
  clientSecretCreatedAt: Date;
  createdAt: Date;
  deactivatedAt: Date | null;
};

export function toAgent(row: AgentRow): Agent {
  return Agent.parse({
    ...row,
    kind: "agent",
    clientSecretCreatedAt: row.clientSecretCreatedAt.toISOString(),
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

export async function connectableAgents(
  db: Queryable,
  approverId: string,
): Promise<OAuthConsentAgent[] | undefined> {
  const rows = await db
    .select({
      agent: {
        id: actor.id,
        handle: actor.handle,
        displayName: actor.displayName,
        description: agent.description,
      },
      team: { id: project.id, key: project.key, name: project.name },
    })
    .from(agent)
    .innerJoin(actor, eq(actor.id, agent.actorId))
    .leftJoin(projectMember, eq(projectMember.actorId, agent.actorId))
    .leftJoin(
      project,
      and(eq(project.id, projectMember.projectId), activeProject()),
    )
    .rightJoin(
      appUser,
      and(
        isNull(actor.deactivatedAt),
        credentialsOpenTo({ account: approverId }, actor.id),
      ),
    )
    .where(and(eq(appUser.actorId, approverId), eq(appUser.role, "admin")))
    .orderBy(asc(actor.handle), asc(project.key));
  if (rows.length === 0) return undefined;
  const listed = rows.filter((row) => row.agent.id !== null);
  return [...Map.groupBy(listed, (row) => row.agent.id).values()].map((held) =>
    OAuthConsentAgent.parse({
      ...held[0]?.agent,
      teams: held.flatMap(({ team }) => team ?? []),
    }),
  );
}

export async function lockAgentForChange(tx: Transaction, id: string) {
  await lockAccountForChange(tx, id, "agent");
  return findAgent(tx, id);
}

export function credentialsOpenTo(
  reader: TeamReader,
  agentId: string | SQLWrapper,
  held?: ProjectId[],
): SQL<boolean> {
  return sql<boolean>`not exists (select 1 from ${project} where ${and(
    eq(project.visibility, "private"),
    sql`${project.id} in (select ${projectMember.projectId} from ${projectMember} where ${projectMember.actorId} = ${agentId})`,
    not(reachesStoredPrivateTeam(reader, project.id, held)),
  )})`;
}

export async function managesCredentials<Mode extends "read" | "lock">(
  db: Mode extends "lock" ? Transaction : Queryable,
  reader: TeamReader,
  agentId: string,
  mode: Mode,
): Promise<boolean> {
  let held: ProjectId[] | undefined;
  if (mode === "lock") {
    await lockAccountForChange(db as Transaction, agentId, "agent");
    const teams = await db
      .select({ id: project.id, visibility: project.visibility })
      .from(project)
      .innerJoin(projectMember, eq(projectMember.projectId, project.id))
      .where(eq(projectMember.actorId, agentId))
      .orderBy(asc(project.id))
      .for("key share", { of: project });
    const closed = teams.filter((team) => team.visibility === "private");
    const ids = closed.map(({ id }) => id);
    held = await holdStoredMembership(
      db as Transaction,
      ids,
      accountOf(reader),
    );
  }
  const { rows } = await db.execute<{ held: boolean }>(
    sql`select ${credentialsOpenTo(reader, agentId, held)} as held`,
  );
  return rows[0]?.held === true;
}

export async function createAgent(
  db: Queryable,
  ownerId: string,
  request: CreateAgent,
): Promise<{ agent: Agent; clientSecret: ClientSecret } | "handle-taken"> {
  const clientSecret = newClientSecret();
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
      await tx.insert(agent).values({
        actorId: id,
        ownerId,
        description: request.description,
        clientId: randomBytes(16).toString("hex"),
        clientSecretHash: clientSecret.hash,
      });
      return {
        agent: toAgent(one(await agentsQuery(tx).where(eq(actor.id, id)))),
        clientSecret: clientSecret.secret,
      };
    });
  } catch (error) {
    if (isUniqueViolation(error, uniqueConstraint.actorHandle)) {
      return "handle-taken";
    }
    throw error;
  }
}

export async function rotateAgentSecret(
  tx: Transaction,
  agentId: string,
): Promise<AgentClientSecret> {
  const clientSecret = newClientSecret();
  const rotated = one(
    await tx
      .update(agent)
      .set({
        clientSecretHash: clientSecret.hash,
        clientSecretCreatedAt: sql`now()`,
      })
      .where(eq(agent.actorId, agentId))
      .returning({
        clientId: agent.clientId,
        clientSecretCreatedAt: agent.clientSecretCreatedAt,
      }),
  );
  await revokeAccessTokensOf(tx, agentId);
  return {
    clientId: rotated.clientId,
    clientSecret: clientSecret.secret,
    clientSecretCreatedAt: rotated.clientSecretCreatedAt.toISOString(),
  };
}
