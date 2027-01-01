import { sql } from "drizzle-orm";
import { sha256 } from "../auth/secrets.ts";
import { one, type Queryable } from "./client.ts";
import { workspace } from "./schema.ts";

async function restoreGeneration(db: Queryable): Promise<string> {
  const rows = await db
    .select({ id: workspace.restoreGeneration })
    .from(workspace);
  return one(rows).id;
}

export async function planningTags(db: Queryable) {
  const generation = await restoreGeneration(db);
  return (...state: (string | number)[]) =>
    `"${generation}.${sha256(JSON.stringify(state)).toString("hex").slice(0, 32)}"`;
}

export async function isOfCurrentGeneration(
  db: Queryable,
  tag: string,
): Promise<boolean> {
  return tag.startsWith(`"${await restoreGeneration(db)}.`);
}

export async function renewRestoreGeneration(db: Queryable): Promise<boolean> {
  const { rowCount } = await db
    .update(workspace)
    .set({ restoreGeneration: sql`gen_random_uuid()` });
  return rowCount === 1;
}
