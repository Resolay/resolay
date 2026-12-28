import type {
  ActorId,
  ProjectId,
  TaskId,
  TaskRef,
  TeamVisibility,
} from "@resolay/schema";
import { and, asc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import { actsAsWorkspaceOwner, type Reader } from "../auth/scopes.ts";
import type { Queryable, Transaction } from "./client.ts";
import { holdCallerRole, lockTaskGraph, lockTeams } from "./locks.ts";
import { type ProjectLookup, projectFor } from "./projects.ts";
import { actor, project, projectMember } from "./schema.ts";
import { delegatesNotJoined, locateTask, lockTaskRows } from "./tasks.ts";

export async function holdMembership(
  tx: Transaction,
  teamIds: readonly ProjectId[],
  actorId: string,
) {
  const teams = await lockTeams(tx, inArray(project.id, [...teamIds]));
  return holdStoredMembership(tx, [...teams.keys()], actorId);
}

export async function holdStoredMembership(
  tx: Transaction,
  teamIds: readonly ProjectId[],
  actorId: string | SQL,
): Promise<ProjectId[]> {
  const rows = await tx
    .select({ id: projectMember.projectId })
    .from(projectMember)
    .where(
      and(
        inArray(projectMember.projectId, [...teamIds]),
        eq(projectMember.actorId, actorId),
      ),
    )
    .orderBy(asc(projectMember.projectId))
    .for("share");
  return rows.map(({ id }) => id);
}

export async function holdManagedTeam(
  tx: Transaction,
  caller: Reader,
  team: SQL,
  strength: "key share" | "no key update" | "update",
): Promise<ProjectLookup> {
  const teams = await lockTeams(tx, team, strength);
  const ids = [...teams.keys()];
  const held = await holdStoredMembership(tx, ids, caller.actor.id);
  return projectFor(tx, caller, inArray(project.id, ids), "manage", held);
}

class DelegateAdded extends Error {}

export async function holdTeamForVisibility(
  tx: Transaction,
  caller: Reader,
  team: SQL,
  visibility: TeamVisibility,
) {
  const outsiders = async (on: Transaction, of = team) =>
    visibility === "private" ? delegatesNotJoined(on, of) : [];
  for (;;) {
    const people = (await outsiders(tx)).map(({ id }) => id);
    try {
      return await tx.transaction(async (attempt) => {
        await holdCallerRole(attempt, caller, people);
        await lockTaskGraph(attempt);
        const lookup = await holdManagedTeam(attempt, caller, team, "update");
        if ("problem" in lookup) return { lookup, delegates: [] };
        const held = eq(project.id, lookup.found.row.id);
        const delegates = await outsiders(attempt, held);
        if (delegates.some(({ id }) => !people.includes(id)))
          throw new DelegateAdded();
        return { lookup, delegates };
      });
    } catch (error) {
      if (!(error instanceof DelegateAdded)) throw error;
    }
  }
}

const nobody = { actorIds: [] };

export async function holdTeams(
  tx: Transaction,
  caller: Reader,
  teamIds: Iterable<ProjectId>,
  named: { actorIds: ActorId[]; memberships?: SQL | undefined } = nobody,
) {
  const me = caller.actor.id;
  const teams = await lockTeams(tx, inArray(project.id, [...teamIds]));
  const activeIds = [...teams.keys()];
  const open = new Set(activeIds.filter((id) => teams.get(id) === "public"));
  const joined = await tx
    .select({ teamId: projectMember.projectId, actorId: projectMember.actorId })
    .from(projectMember)
    .where(
      and(
        inArray(projectMember.projectId, activeIds),
        or(eq(projectMember.actorId, me), named.memberships),
      ),
    )
    .orderBy(asc(projectMember.projectId), asc(projectMember.actorId))
    .for("share");
  const ids = [me, ...named.actorIds, ...joined.map((row) => row.actorId)];
  const actors = await tx
    .select({ id: actor.id, kind: actor.kind })
    .from(actor)
    .where(and(inArray(actor.id, ids), isNull(actor.deactivatedAt)));
  const active = new Map(actors.map(({ id, kind }) => [id, kind]));
  if (!active.has(me)) return null;
  const every = actsAsWorkspaceOwner(caller) ? activeIds : [];
  const mine = joined.filter((row) => row.actorId === me);
  return {
    teams,
    open,
    reached: new Set([
      ...every,
      ...mine.map(({ teamId }) => teamId),
      ...(caller.visits ? open : []),
    ]),
    membersOf: (id: ProjectId) => {
      const members = joined.filter((row) => row.teamId === id);
      const ids = members.map((row) => row.actorId as ActorId);
      return new Set(ids.filter((member) => active.has(member)));
    },
    visitorsOf: (id: ProjectId) => {
      const people = named.actorIds.filter((at) => active.get(at) === "human");
      return new Set(open.has(id) ? people : []);
    },
  };
}

export async function holdEachTeam(
  tx: Transaction,
  caller: Reader,
  teamIds: readonly ProjectId[],
  named?: Parameters<typeof holdTeams>[3],
) {
  const held = await holdTeams(tx, caller, teamIds, named);
  return held && teamIds.every((id) => held.reached.has(id)) ? held : null;
}

export class TaskMoved extends Error {}

export async function confirmTaskTeam(
  tx: Transaction,
  reader: Reader,
  located: { id: TaskId; projectId: ProjectId },
) {
  const task = await locateTask(tx, reader, located.id);
  if (task && task.projectId !== located.projectId) throw new TaskMoved();
  return task;
}

export async function retryTaskMove<T>(
  tx: Queryable,
  work: (attempt: Transaction) => Promise<T>,
) {
  for (;;) {
    try {
      return await tx.transaction(work);
    } catch (error) {
      if (!(error instanceof TaskMoved)) throw error;
    }
  }
}

export async function holdTask(
  tx: Transaction,
  reader: Reader,
  ref: TaskRef,
  people: readonly ActorId[] = [],
) {
  return retryTaskMove(tx, async (attempt) => {
    const located = await locateTask(attempt, reader, ref);
    if (!located) return null;
    const { id, projectId: team } = located;
    const caller = await holdCallerRole(attempt, reader, people);
    const named =
      people.length > 0
        ? {
            actorIds: [...people],
            memberships: and(
              eq(projectMember.projectId, team),
              inArray(projectMember.actorId, [...people]),
            ),
          }
        : undefined;
    const held = await holdEachTeam(attempt, caller, [team], named);
    if (held) await lockTaskRows(attempt, [id], "share");
    const task = await confirmTaskTeam(attempt, caller, located);
    if (!held) return null;
    const members = held.membersOf(team);
    return task && { ...task, members, teamIsOpen: held.open.has(team) };
  });
}
