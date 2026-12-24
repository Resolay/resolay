import {
  type Actor,
  type ActorId,
  type ProjectId,
  type ProjectKey,
  ViewPreferences,
  type ViewPreferencesId,
  type ViewPreferencesType,
  type ViewPreferencesValues,
  type ViewType,
  withTeamId,
} from "@resolay/schema";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import type { Reader } from "../auth/scopes.ts";
import { acceptedPreferences } from "../domain/view-preferences.ts";
import { one, type Queryable } from "./client.ts";
import { type ProjectRefusal, projectFor, projectKeyIs } from "./projects.ts";
import { project, viewPreferences } from "./schema.ts";

type ViewPreferencesRow = typeof viewPreferences.$inferSelect;

type ViewScope = { viewType: ViewType; projectId: ProjectId | null };

export function toViewPreferences(row: ViewPreferencesRow): ViewPreferences {
  return withTeamId(
    ViewPreferences.parse({
      ...row,
      preferences: acceptedPreferences(row.viewType, row.preferences),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }),
  );
}

export async function visibleProjectId(
  db: Queryable,
  reader: Reader,
  key: ProjectKey | undefined,
): Promise<{ projectId: ProjectId | null } | ProjectRefusal> {
  if (key === undefined) return { projectId: null };
  const lookup = await projectFor(db, reader, projectKeyIs(key), "read");
  return "problem" in lookup ? lookup : { projectId: lookup.found.row.id };
}

export async function viewPreferencesFor(
  db: Queryable,
  reader: Actor,
  { viewType, projectId }: ViewScope,
): Promise<ViewPreferences[]> {
  const rows = await db
    .select()
    .from(viewPreferences)
    .where(
      and(
        eq(viewPreferences.viewType, viewType),
        projectId === null
          ? isNull(viewPreferences.projectId)
          : eq(viewPreferences.projectId, projectId),
        or(
          eq(viewPreferences.type, "workspace"),
          eq(viewPreferences.userId, reader.id),
        ),
      ),
    )
    .orderBy(asc(viewPreferences.type));
  return rows.map(toViewPreferences);
}

export async function saveViewPreferences(
  db: Queryable,
  saved: ViewScope & {
    type: ViewPreferencesType;
    userId: ActorId | null;
    preferences: ViewPreferencesValues;
  },
): Promise<ViewPreferences> {
  return toViewPreferences(
    one(
      await db
        .insert(viewPreferences)
        .values(saved)
        .onConflictDoUpdate({
          target: [
            viewPreferences.type,
            viewPreferences.viewType,
            viewPreferences.projectId,
            viewPreferences.userId,
          ],
          set: {
            id: sql`excluded.id`,
            preferences: sql`excluded.preferences`,
            createdAt: sql`excluded.created_at`,
            updatedAt: sql`excluded.updated_at`,
          },
        })
        .returning(),
    ),
  );
}

export async function namedViewPreferences(
  db: Queryable,
  id: ViewPreferencesId,
): Promise<ViewPreferencesRow | undefined> {
  const [row] = await db
    .select()
    .from(viewPreferences)
    .where(eq(viewPreferences.id, id));
  return row;
}

export async function visibleTo(
  db: Queryable,
  reader: Reader,
  row: ViewPreferencesRow,
): Promise<boolean> {
  if (row.type === "user" && row.userId !== reader.actor.id) return false;
  if (row.projectId === null) return true;
  const lookup = await projectFor(
    db,
    reader,
    eq(project.id, row.projectId),
    "read",
  );
  return !("problem" in lookup);
}

export async function replacePreferences(
  db: Queryable,
  id: ViewPreferencesId,
  preferences: ViewPreferencesValues,
): Promise<ViewPreferences | undefined> {
  const [row] = await db
    .update(viewPreferences)
    .set({ preferences, updatedAt: sql`now()` })
    .where(eq(viewPreferences.id, id))
    .returning();
  return row && toViewPreferences(row);
}

export async function deleteViewPreferences(
  db: Queryable,
  id: ViewPreferencesId,
): Promise<void> {
  await db.delete(viewPreferences).where(eq(viewPreferences.id, id));
}
