import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  dataBeyond,
  effectsAfter,
  type Impact,
  undeclared,
} from "./migration-effects.ts";
import { migrationsFolder, migrationsUpTo } from "./migrations-folder.ts";

const lastWithoutImpact = "0086_restore_generation";
const options = { tags: ["full", "migrations"], timeout: 60_000 };

test(
  "every migration from 0087 on declares what it does to existing data",
  options,
  async ({ annotate, skip }) => {
    const before = migrationsUpTo(lastWithoutImpact);
    const read = (file: string) =>
      readFileSync(join(migrationsFolder, file), "utf8");
    const { entries } = JSON.parse(read("meta/_journal.json")) as {
      entries: { tag: string }[];
    };
    const tags = entries
      .map(({ tag }) => tag)
      .filter((tag) => tag > lastWithoutImpact);
    skip(tags.length === 0, "No migration from 0087 on");
    const effects = await effectsAfter(
      before,
      tags.map((tag) => read(`${tag}.sql`)),
    );
    const problems: string[] = [];
    for (const [index, seen] of effects.entries()) {
      const tag = tags[index];
      const declared = JSON.parse(read(`${tag}.impact.json`)) as Impact;
      problems.push(...undeclared(declared, seen).map((p) => `${tag}: ${p}`));
      if (dataBeyond(declared, seen))
        await annotate(
          `${tag} declares data ${declared.data}, and the comparison saw less`,
        );
    }
    expect(problems).toEqual([]);
  },
);

const none = { data: "none", rewrites: [] } as const;

const fixtures: {
  sql: string;
  right: Impact;
  wrong?: Impact;
  problems?: string[];
}[] = [
  {
    sql: `DO $$
      DECLARE
        prior_timeout text := current_setting('lock_timeout');
      BEGIN
        SET LOCAL lock_timeout = '1250ms';
        ALTER TABLE workspace ADD COLUMN fixture uuid DEFAULT gen_random_uuid() NOT NULL;
        PERFORM set_config('lock_timeout', prior_timeout, true);
      END;
      $$;`,
    right: { data: "none", rewrites: ["workspace"] },
    wrong: none,
    problems: ["rewrites lacks workspace"],
  },
  {
    sql: `ALTER TABLE task ADD COLUMN fixture varchar(9) DEFAULT 'a' NOT NULL,
        ADD CONSTRAINT fixture CHECK (fixture <> '');
      CREATE INDEX fixture ON task (fixture);`,
    right: none,
    wrong: { data: "none", rewrites: ["task"] },
    problems: ["rewrites names task, which is not rewritten"],
  },
  { sql: "ALTER TABLE task ALTER COLUMN fixture TYPE text;", right: none },
  {
    sql: "ALTER TABLE label ADD COLUMN fixture text;--> statement-breakpoint UPDATE label SET fixture = name;",
    right: { data: "backfill", rewrites: [] },
    wrong: none,
    problems: ["data is none, but label has a backfill"],
  },
  {
    sql: `ALTER TABLE status ADD COLUMN fixture text;
      UPDATE status SET fixture = name, color = '#000000';`,
    right: { data: "rewrite", rewrites: [] },
    wrong: { data: "backfill", rewrites: [] },
    problems: ["data is backfill, but status has a rewrite"],
  },
  {
    sql: "ALTER TABLE label ALTER COLUMN name TYPE text USING upper(name);",
    right: { data: "rewrite", rewrites: ["label"] },
    wrong: { data: "backfill", rewrites: ["label"] },
    problems: ["data is backfill, but label has a rewrite"],
  },
  {
    sql: `ALTER TABLE task_change ADD COLUMN fixture integer,
        ALTER COLUMN relay SET EXPRESSION AS (false);`,
    right: { data: "rewrite", rewrites: ["task_change"] },
    wrong: { data: "none", rewrites: ["task_change"] },
    problems: ["data is none, but task_change has a rewrite"],
  },
  {
    sql: "ALTER TYPE status_type RENAME VALUE 'backlog' TO 'fixture';",
    right: { data: "rewrite", rewrites: [] },
    wrong: none,
    problems: ["data is none, but status_type has a rewrite"],
  },
  {
    sql: `ALTER TABLE task DISABLE TRIGGER USER;
      UPDATE task SET title = upper(title);
      ALTER TABLE task ENABLE TRIGGER USER;`,
    right: { data: "rewrite", rewrites: [] },
    wrong: none,
    problems: [
      "data is none, but task has a backfill",
      "data is none, but task has a rewrite",
    ],
  },
  {
    sql: "DELETE FROM favorite;",
    right: { data: "delete", rewrites: [] },
    wrong: { data: "rewrite", rewrites: [] },
    problems: ["data is rewrite, but favorite has a delete"],
  },
  {
    sql: "ALTER TABLE label DROP COLUMN color; DROP TABLE reaction;",
    right: { data: "delete", rewrites: [] },
    wrong: { data: "rewrite", rewrites: [] },
    problems: [
      "data is rewrite, but label has a delete",
      "data is rewrite, but reaction has a delete",
    ],
  },
];

test(
  "a declaration passes when it covers the effects of its migration and fails when it does not",
  options,
  async () => {
    const unwatched = `ALTER TABLE label DISABLE TRIGGER ALL;
    ALTER TABLE label ENABLE TRIGGER ALL;
    ALTER EVENT TRIGGER watched_rewriting DISABLE;`;
    const effects = await effectsAfter(migrationsUpTo(lastWithoutImpact), [
      ...fixtures.map(({ sql }) => sql),
      unwatched,
    ]);
    expect(
      effects.map((seen, index) =>
        undeclared(fixtures[index]?.right ?? none, seen),
      ),
    ).toEqual([
      ...fixtures.map(() => []),
      [
        "the migration turned off the triggers that watch full rewrites",
        "the migration turned off the triggers that watch label",
      ],
    ]);
    for (const [index, { wrong, problems }] of fixtures.entries()) {
      const seen = effects[index];
      if (seen && wrong) expect(undeclared(wrong, seen)).toEqual(problems);
    }
    expect(
      effects
        .slice(0, fixtures.length)
        .map((seen) => dataBeyond({ data: "delete", rewrites: [] }, seen)),
    ).toEqual(fixtures.map(({ right }) => right.data !== "delete"));
  },
);
