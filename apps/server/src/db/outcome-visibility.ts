import type { OutcomeId, ProjectId, TaskChange } from "@resolay/schema";
import { and, eq, exists, isNull, or, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Queryable } from "./client.ts";
import {
  accountOf,
  reachesEveryTeam,
  readsTeam,
  type TeamReader,
} from "./projects.ts";
import { actor, outcomeTeam, task } from "./schema.ts";

function activeActor(db: Queryable, reader: TeamReader) {
  return exists(
    db
      .select({ id: actor.id })
      .from(actor)
      .where(and(eq(actor.id, accountOf(reader)), isNull(actor.deactivatedAt))),
  );
}

function outcomeMemberships(
  db: Queryable,
  reader: TeamReader,
  id?: typeof task.outcomeId,
) {
  return db
    .selectDistinct({ id: outcomeTeam.outcomeId })
    .from(outcomeTeam)
    .where(
      and(
        id && eq(outcomeTeam.outcomeId, id),
        readsTeam(reader, outcomeTeam.teamId),
      ),
    );
}

export const canReadOutcome = (
  reader: TeamReader,
  outcomeId: SQL | AnyPgColumn | OutcomeId,
) =>
  sql`EXISTS (SELECT 1 FROM ${outcomeTeam} WHERE ${outcomeTeam.outcomeId} = ${outcomeId} AND ${readsTeam(reader, outcomeTeam.teamId)})`;

export function shownTaskOutcome(db: Queryable, reader: TeamReader) {
  const visible = and(
    activeActor(db, reader),
    or(
      reachesEveryTeam(reader),
      exists(outcomeMemberships(db, reader, task.outcomeId)),
    ),
  );
  return sql<OutcomeId | null>`case when ${visible} then ${task.outcomeId} end`;
}

export async function outcomeVisibility(db: Queryable, reader: TeamReader) {
  const [access] = await db
    .select({
      ids: sql<OutcomeId[]>`array(${outcomeMemberships(db, reader)})`,
    })
    .from(actor)
    .where(and(eq(actor.id, accountOf(reader)), isNull(actor.deactivatedAt)));
  const visible = new Set(access?.ids);
  return (id: OutcomeId) => visible.has(id);
}

export type OutcomeVisibility = (id: OutcomeId) => boolean;

export async function outcomeVisibilityOfTeam(
  db: Queryable,
  teamId: ProjectId | null,
): Promise<OutcomeVisibility> {
  const rows = teamId
    ? await db
        .select({ id: outcomeTeam.outcomeId })
        .from(outcomeTeam)
        .where(eq(outcomeTeam.teamId, teamId))
    : [];
  const visible = new Set(rows.map((row) => row.id));
  return (id) => visible.has(id);
}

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
