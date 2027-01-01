import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabase } from "./database.ts";
import { migrationsUpTo } from "./migrations-folder.ts";

const severities = ["none", "backfill", "rewrite", "delete"] as const;
type Severity = (typeof severities)[number];
export type Impact = { data: Severity; rewrites: readonly string[] };
export type Effects = {
  data: { severity: Severity; table: string }[];
  rewrites: string[];
  unwatched: string[];
};

const watch = `
DROP SCHEMA IF EXISTS watched CASCADE;
CREATE SCHEMA watched;
CREATE TABLE watched.existing AS
  SELECT attrelid, attnum, attname, relname
  FROM pg_attribute JOIN pg_class ON pg_class.oid = attrelid
  WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
    AND attnum > 0 AND NOT attisdropped;
CREATE TABLE watched.seen (attrelid oid, severity text);
CREATE TABLE watched.rewritten (attrelid oid, reason integer);
CREATE FUNCTION watched.statement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO watched.seen VALUES (TG_RELID, TG_ARGV[0]);
  RETURN NULL;
END $$;
CREATE FUNCTION watched.rewriting() RETURNS event_trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO watched.rewritten VALUES
    (pg_event_trigger_table_rewrite_oid(), pg_event_trigger_table_rewrite_reason());
END $$;
CREATE EVENT TRIGGER watched_rewriting ON table_rewrite EXECUTE FUNCTION watched.rewriting();
ALTER EVENT TRIGGER watched_rewriting ENABLE ALWAYS;
DO $$
DECLARE
  existing record;
BEGIN
  FOR existing IN
    SELECT attrelid::regclass AS name, string_agg(quote_ident(attname), ', ') AS columns
    FROM watched.existing GROUP BY attrelid
  LOOP
    EXECUTE format($sql$
      CREATE TRIGGER watched_delete BEFORE DELETE OR TRUNCATE ON %1$s
        EXECUTE FUNCTION watched.statement('delete');
      CREATE TRIGGER watched_rewrite BEFORE UPDATE OF %2$s ON %1$s
        EXECUTE FUNCTION watched.statement('rewrite');
      CREATE TRIGGER watched_backfill BEFORE UPDATE ON %1$s
        EXECUTE FUNCTION watched.statement('backfill');
      ALTER TABLE %1$s ENABLE ALWAYS TRIGGER watched_delete,
        ENABLE ALWAYS TRIGGER watched_rewrite, ENABLE ALWAYS TRIGGER watched_backfill;
    $sql$, existing.name, existing.columns);
  END LOOP;
END $$;
DELETE FROM pg_depend USING pg_trigger
WHERE classid = 'pg_trigger'::regclass AND objid = pg_trigger.oid
  AND refobjsubid > 0 AND tgname = 'watched_rewrite'`;

const unwatched = `
SELECT DISTINCT existing.relname AS table
FROM watched.existing JOIN pg_class ON pg_class.oid = attrelid
WHERE 3 > (
  SELECT count(*) FROM pg_trigger
  WHERE tgrelid = attrelid AND tgname LIKE 'watched\\_%' AND tgenabled = 'A')
UNION ALL
SELECT 'full rewrites' WHERE NOT EXISTS (
  SELECT FROM pg_event_trigger WHERE evtname = 'watched_rewriting' AND evtenabled = 'A')
ORDER BY 1`;

const dataEffects = `
SELECT DISTINCT severity, relname AS table FROM (
  SELECT * FROM watched.seen
  UNION ALL
  SELECT attrelid, 'rewrite' FROM watched.rewritten
  WHERE reason & 4 > 0 OR reason & 2 > 0 AND NOT EXISTS (
    SELECT FROM pg_attribute AS now
    WHERE now.attrelid = rewritten.attrelid AND attnum > 0 AND NOT attisdropped
      AND attnum NOT IN (SELECT attnum FROM watched.existing WHERE attrelid = now.attrelid))
  UNION ALL
  SELECT attrelid, 'delete' FROM watched.existing
  LEFT JOIN pg_attribute USING (attrelid, attnum)
  WHERE attisdropped IS NOT FALSE
) AS effect JOIN watched.existing USING (attrelid)
ORDER BY relname, severity`;

const rewrites = `
SELECT DISTINCT relname AS table
FROM watched.rewritten JOIN watched.existing USING (attrelid) ORDER BY relname`;

export function tagsAfter(folder: string, lastTag: string): string[] {
  const { entries } = JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8"),
  ) as { entries: { tag: string }[] };
  const tags = entries.map(({ tag }) => tag);
  if (!tags.includes(lastTag)) throw new Error(`${folder} has no ${lastTag}`);
  return tags.slice(tags.indexOf(lastTag) + 1);
}

export async function effectsAfter(
  folder: string,
  lastTag: string,
): Promise<Map<string, Effects>> {
  const { pool } = await createDatabase("empty");
  const apply = (tag: string) =>
    migrate(drizzle({ client: pool }), {
      migrationsFolder: migrationsUpTo(tag, folder),
    });
  const tables = async (query: string) =>
    (await pool.query<{ table: string }>(query)).rows.map(({ table }) => table);
  await apply(lastTag);
  const effects = new Map<string, Effects>();
  for (const tag of tagsAfter(folder, lastTag)) {
    await pool.query(watch);
    await apply(tag);
    effects.set(tag, {
      data: (await pool.query(dataEffects)).rows,
      rewrites: await tables(rewrites),
      unwatched: await tables(unwatched),
    });
  }
  return effects;
}

const rank = (severity: Severity) => severities.indexOf(severity);

export function dataBeyond(declared: Impact, { data }: Effects): boolean {
  return (
    data.every(({ severity }) => rank(severity) < rank(declared.data)) &&
    declared.data !== "none"
  );
}

export function undeclared(declared: Impact, effects: Effects): string[] {
  return [
    ...effects.unwatched.map(
      (table) => `the migration turned off the triggers that watch ${table}`,
    ),
    ...effects.data
      .filter(({ severity }) => rank(severity) > rank(declared.data))
      .map(
        ({ severity, table }) =>
          `data is ${declared.data}, but ${table} has a ${severity}`,
      ),
    ...effects.rewrites
      .filter((table) => !declared.rewrites.includes(table))
      .map((table) => `rewrites lacks ${table}`),
    ...declared.rewrites
      .filter((table) => !effects.rewrites.includes(table))
      .map((table) => `rewrites names ${table}, which is not rewritten`),
  ];
}
