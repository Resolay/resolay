import type {
  ActorId,
  ProjectId,
  TaskRef,
  TeamVisibility,
} from "@resolay/schema";
import { and, asc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import { actsAsWorkspaceOwner, type Reader } from "../auth/scopes.ts";
import type { Transaction } from "./client.ts";
import { holdCallerRole, lockTaskGraph } from "./locks.ts";
import { type ProjectLookup, projectFor } from "./projects.ts";
import { actor, project, projectMember } from "./schema.ts";
import { delegatesNotJoined, locateTask, lockTaskRows } from "./tasks.ts";

export async function lockTeams(tx: Transaction, ...where: SQL[]) {
  const rows = await tx
    .select({ id: project.id })
    .from(project)
    .where(and(...where))
    .orderBy(asc(project.id))
    .for("key share");
  return new Set(rows.map(({ id }) => id));
}

export async function holdMembership(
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
  strength: "no key update" | "update",
): Promise<ProjectLookup> {
  const rows = await tx
    .select({ id: project.id })
    .from(project)
    .where(team)
    .for(strength);
  const ids = rows.map(({ id }) => id);
  const held = await holdMembership(tx, ids, caller.actor.id);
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
  const inTeams = inArray(project.id, [...teamIds]);
  const open = await lockTeams(tx, inTeams, eq(project.visibility, "public"));
  const joined = await tx
    .select({ teamId: projectMember.projectId, actorId: projectMember.actorId })
    .from(projectMember)
    .where(
      or(
        and(
          eq(projectMember.actorId, me),
          inArray(projectMember.projectId, [...teamIds]),
        ),
        named.memberships,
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
  const every = actsAsWorkspaceOwner(caller)
    ? await tx.select({ id: project.id }).from(project).where(inTeams)
    : [];
  const mine = joined.filter((row) => row.actorId === me);
  return {
    open,
    reached: new Set([
      ...every.map(({ id }) => id),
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

class TaskMoved extends Error {}

export async function holdTask(
  tx: Transaction,
  reader: Reader,
  ref: TaskRef,
  people: readonly ActorId[] = [],
) {
  for (;;) {
    const located = await locateTask(tx, reader, ref);
    if (!located) return null;
    const { id, projectId: team } = located;
    try {
      return await tx.transaction(async (attempt) => {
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
        if (!held) return null;
        await lockTaskRows(attempt, [id], "share");
        const task = await locateTask(attempt, caller, id);
        if (task && task.projectId !== team) throw new TaskMoved();
        const members = held.membersOf(team);
        return task && { ...task, members, teamIsOpen: held.open.has(team) };
      });
    } catch (error) {
      if (!(error instanceof TaskMoved)) throw error;
    }
  }
}
