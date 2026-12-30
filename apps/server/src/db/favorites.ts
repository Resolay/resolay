import {
  type CreateFavorite,
  Favorite,
  type FavoriteId,
  type MoveFavorite,
  maxFavorites,
} from "@resolay/schema";
import { and, type SQL, sql } from "drizzle-orm";
import type { Reader } from "../auth/scopes.ts";
import type { Refusable } from "../events/log.ts";
import { type Database, readSnapshot, type Transaction } from "./client.ts";
import { retryTaskMove, TaskMoved } from "./held-teams.ts";
import { holdCallerRole, lockTeams, lockUserAccount } from "./locks.ts";
import { callerInSnapshot } from "./outcomes.ts";
import { readsTeam } from "./projects.ts";
import { activeProject, favorite, outcomeTeam, project } from "./schema.ts";
import { readsView } from "./views.ts";

const notFound = { refusal: { problem: "not-found" } } as const;
type AddRefusal = { problem: "not-found" | "too-many-favorites" };

async function favoritesOf(tx: Transaction, reader: Reader, workspace = true) {
  const { rows } = await tx.execute(sql`
    SELECT favorite.id, coalesce(team_id, view_id, favorite.outcome_id, task_id) AS "targetId",
      CASE WHEN team_id IS NOT NULL THEN 'team' WHEN view_id IS NOT NULL THEN 'view' WHEN task_id IS NOT NULL THEN 'task' ELSE 'outcome' END AS type,
      coalesce(saved_view.name, outcome.name, task.title, project.name) AS name,
      coalesce('/project/' || outcome.id, '/tasks/' || project.key || '-' || task.number, '/teams/' || project.key || coalesce('/views/' || view_id, ''), '/views/' || view_id) AS path,
      CASE WHEN task_id IS NOT NULL THEN jsonb_build_object('type', status.type, 'color', status.color) END AS status,
      to_char(coalesce(outcome.archived_at, task.archived_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "archivedAt"
    FROM favorite
    LEFT JOIN saved_view ON saved_view.id = view_id
    LEFT JOIN outcome ON outcome.id = favorite.outcome_id
    LEFT JOIN task ON task.id = task_id
    LEFT JOIN status ON status.id = task.status_id
    LEFT JOIN project ON project.id = coalesce(team_id, saved_view.project_id, task.project_id)
    WHERE user_id = ${reader.actor.id} AND CASE
      WHEN favorite.outcome_id IS NOT NULL THEN EXISTS (SELECT FROM outcome_team WHERE outcome_team.outcome_id = outcome.id AND ${readsTeam(reader, outcomeTeam.teamId)})
      WHEN view_id IS NOT NULL THEN ${readsView(reader, workspace ? "both" : "team")}
      ELSE ${readsTeam(reader, project.id)} END
    ORDER BY favorite.position`);
  return rows.map((row) => Favorite.parse(row));
}

export function listFavorites(
  db: Database,
  authenticated: Reader,
  workspace = false,
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    return caller && favoritesOf(tx, caller, workspace);
  }, readSnapshot);
}

async function holdList(tx: Transaction, authenticated: Reader) {
  await lockUserAccount(tx, authenticated.actor.id, "change");
  return holdCallerRole(tx, authenticated);
}

async function holdFavoriteTeams(tx: Transaction, refs: SQL) {
  const where = sql`project.id IN (
    SELECT coalesce(f.team_id, saved_view.project_id, task.project_id, outcome_team.team_id)
    FROM (${refs}) f
    LEFT JOIN saved_view ON saved_view.id = f.view_id
    LEFT JOIN task ON task.id = f.task_id
    LEFT JOIN outcome_team ON outcome_team.outcome_id = f.outcome_id
  )`;
  const teams = await lockTeams(tx, where);
  await tx.execute(
    sql`SELECT FROM outcome WHERE id IN (SELECT outcome_id FROM (${refs}) f) ORDER BY id FOR SHARE`,
  );
  await tx.execute(
    sql`SELECT FROM task WHERE id IN (SELECT task_id FROM (${refs}) f) ORDER BY id FOR SHARE`,
  );
  const workspace = await tx.execute(
    sql`SELECT FROM saved_view WHERE project_id IS NULL AND id IN (SELECT view_id FROM (${refs}) f) ORDER BY id FOR SHARE`,
  );
  const current = await tx
    .select({ id: project.id })
    .from(project)
    .where(and(where, activeProject()));
  const same = current.every(({ id }) => teams.has(id));
  if (!same || current.length !== teams.size) throw new TaskMoved();
  return teams.size || workspace.rowCount;
}

export async function addFavorite(
  tx: Transaction,
  authenticated: Reader,
  { type, id }: CreateFavorite,
): Promise<Refusable<{ added: boolean; body: Favorite }, AddRefusal>> {
  const caller = await holdList(tx, authenticated);
  const userId = caller.actor.id;
  const column = `${type}Id` as const;
  const refs = sql`SELECT ${type === "team" ? id : null}::uuid AS team_id,
    ${type === "task" ? id : null}::uuid AS task_id,
    ${type === "view" ? id : null}::uuid AS view_id,
    ${type === "outcome" ? id : null}::uuid AS outcome_id`;
  if (!(await retryTaskMove(tx, (on) => holdFavoriteTeams(on, refs))))
    return notFound;
  if (type === "view") {
    const held = await tx.execute(
      sql`SELECT FROM saved_view WHERE id = ${id} AND ${readsView(caller, "both")} FOR KEY SHARE`,
    );
    if (!held.rowCount) return notFound;
  }
  const position = sql`(SELECT coalesce(max(position), 0) + 1 FROM favorite WHERE user_id = ${userId})`;
  const { rowCount } = await tx
    .insert(favorite)
    .values({ userId, [column]: id, position })
    .onConflictDoNothing();
  const list = await favoritesOf(tx, caller);
  const body = list.find((at) => at.type === type && at.targetId === id);
  if (!body) return notFound;
  const added = rowCount === 1;
  if (added && list.length > maxFavorites)
    return { refusal: { problem: "too-many-favorites" } };
  return { result: { added, body }, events: [] };
}

export async function moveFavorite(
  tx: Transaction,
  authenticated: Reader,
  id: FavoriteId,
  to: MoveFavorite,
) {
  const caller = await holdList(tx, authenticated);
  const refs = sql`SELECT * FROM favorite WHERE user_id = ${caller.actor.id}`;
  await retryTaskMove(tx, (on) => holdFavoriteTeams(on, refs));
  const list = await favoritesOf(tx, caller);
  const [beside, side] = "before" in to ? [to.before, -0.5] : [to.after, 0.5];
  const moved = list.find((at) => at.id === id);
  if (!moved || !list.some((at) => at.id === beside)) return notFound;
  await tx.execute(sql`
    UPDATE favorite SET position = slots.position FROM (
      SELECT own.id, row_number() OVER (ORDER BY CASE WHEN own.id = ${id} THEN beside.position + ${side}::numeric ELSE own.position END) AS place
      FROM favorite AS own JOIN favorite AS beside ON beside.id = ${beside} AND beside.user_id = own.user_id
      WHERE own.id IN ${list.map((at) => at.id)}
    ) AS next JOIN (
      SELECT position, row_number() OVER (ORDER BY position) AS place FROM favorite WHERE id IN ${list.map((at) => at.id)}
    ) AS slots USING (place) WHERE next.id = favorite.id`);
  return { result: moved, events: [] };
}

export function removeFavorite(db: Database, me: string, id: FavoriteId) {
  return retryTaskMove(db, async (tx) => {
    await lockUserAccount(tx, me, "change");
    const where = sql`user_id = ${me} AND id = ${id}`;
    const held = await holdFavoriteTeams(
      tx,
      sql`SELECT * FROM favorite WHERE ${where}`,
    );
    if (!held) return (await tx.$count(favorite, where)) === 0;
    await tx.delete(favorite).where(where);
    return true;
  });
}
