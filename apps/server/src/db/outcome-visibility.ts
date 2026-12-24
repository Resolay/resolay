import type { OutcomeId, TaskChange } from "@resolay/schema";
import { and, eq, exists, isNull, or, sql } from "drizzle-orm";
import type { WorkspaceAuthority } from "../auth/scopes.ts";
import type { Queryable } from "./client.ts";
import { actor, appUser, outcomeTeam, projectMember, task } from "./schema.ts";

export type OutcomeReader = {
  actor: { id: string };
  authority: WorkspaceAuthority;
};

function activeActor(db: Queryable, reader: OutcomeReader) {
  return exists(
    db
      .select({ id: actor.id })
      .from(actor)
      .where(and(eq(actor.id, reader.actor.id), isNull(actor.deactivatedAt))),
  );
}

function canSeeAllOutcomes(db: Queryable, reader: OutcomeReader) {
  if (reader.authority !== "full") return undefined;
  return exists(
    db
      .select({ id: appUser.actorId })
      .from(appUser)
      .where(
        and(eq(appUser.actorId, reader.actor.id), eq(appUser.role, "admin")),
      ),
  );
}

function outcomeMemberships(
  db: Queryable,
  reader: OutcomeReader,
  id?: typeof task.outcomeId,
) {
  return db
    .selectDistinct({ id: outcomeTeam.outcomeId })
    .from(outcomeTeam)
    .innerJoin(projectMember, eq(projectMember.projectId, outcomeTeam.teamId))
    .where(
      and(
        id && eq(outcomeTeam.outcomeId, id),
        eq(projectMember.actorId, reader.actor.id),
      ),
    );
}

export function shownTaskOutcome(db: Queryable, reader: OutcomeReader) {
  const visible = and(
    activeActor(db, reader),
    or(
      canSeeAllOutcomes(db, reader),
      exists(outcomeMemberships(db, reader, task.outcomeId)),
    ),
  );
  return sql<OutcomeId | null>`case when ${visible} then ${task.outcomeId} end`;
}

export async function outcomeVisibility(db: Queryable, reader: OutcomeReader) {
  const [access] = await db
    .select({
      all: sql<boolean>`${canSeeAllOutcomes(db, reader) ?? sql`false`}`,
      ids: sql<OutcomeId[]>`array(${outcomeMemberships(db, reader)})`,
    })
    .from(actor)
    .where(and(eq(actor.id, reader.actor.id), isNull(actor.deactivatedAt)));
  const visible = new Set(access?.ids);
  return (id: OutcomeId) => access?.all === true || visible.has(id);
}

export type OutcomeVisibility = (id: OutcomeId) => boolean;

export function showTaskOutcome<
  T extends { outcomeId?: OutcomeId | null | undefined },
>(task: T, visible: OutcomeVisibility): T {
  return task.outcomeId && !visible(task.outcomeId)
    ? { ...task, outcomeId: null }
    : task;
}

export function showChangeOutcome<T extends Pick<TaskChange, "changes">>(
  change: T,
  visible: OutcomeVisibility,
): T {
  const link = change.changes.outcomeId;
  if (!link) return change;
  const hideFrom = link.from !== null && !visible(link.from);
  const hideTo = link.to !== null && !visible(link.to);
  if (!hideFrom && !hideTo) return change;
  return {
    ...change,
    changes: {
      ...change.changes,
      outcomeId: {
        ...link,
        ...(hideFrom && { from: null, fromHidden: { hidden: true } }),
        ...(hideTo && { to: null, toHidden: { hidden: true } }),
      },
    },
  };
}
