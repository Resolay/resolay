import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  dataBeyond,
  effectsAfter,
  type Impact,
  tagsAfter,
  undeclared,
} from "./migration-effects.ts";
import { migrationsFolder, migrationsUpTo } from "./migrations-folder.ts";

const lastWithoutImpact = "0086_restore_generation";
const options = { tags: ["full", "migrations"], timeout: 60_000 };

test(
  "every migration from 0087 on declares what it does to existing data",
  options,
  async ({ annotate, skip }) => {
    skip(
      tagsAfter(migrationsFolder, lastWithoutImpact).length === 0,
      "No migration from 0087 on",
    );
    const problems: string[] = [];
    for (const [tag, effects] of await effectsAfter(
      migrationsFolder,
      lastWithoutImpact,
    )) {
      const declared = JSON.parse(
        readFileSync(join(migrationsFolder, `${tag}.impact.json`), "utf8"),
      ) as Impact;
      problems.push(
        ...undeclared(declared, effects).map((p) => `${tag}: ${p}`),
      );
      if (dataBeyond(declared, effects))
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
    sql: `ALTER TABLE label ADD COLUMN fixture text;
      UPDATE label SET fixture = name;`,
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

function folderWith(statements: string[]): string {
  const folder = migrationsUpTo(lastWithoutImpact);
  const path = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  const last = journal.entries.at(-1);
  if (!last) throw new Error("The journal is empty");
  for (const [index, statement] of statements.entries()) {
    const tag = `fixture_${index}`;
    appendFileSync(join(folder, `${tag}.sql`), statement);
    journal.entries.push({ ...last, tag, when: last.when + index + 1 });
  }
  writeFileSync(path, JSON.stringify(journal));
  return folder;
}

test(
  "a declaration passes when it covers the effects of its migration and fails when it does not",
  options,
  async () => {
    const unwatched = `ALTER TABLE label DISABLE TRIGGER ALL;
    ALTER TABLE label ENABLE TRIGGER ALL;
    ALTER EVENT TRIGGER watched_rewriting DISABLE;`;
    const effects = [
      ...(
        await effectsAfter(
          folderWith([...fixtures.map(({ sql }) => sql), unwatched]),
          lastWithoutImpact,
        )
      ).values(),
    ];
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
  },
);

test("a folder without the last migration that needs no impact file is refused", () => {
  expect(() =>
    tagsAfter(migrationsUpTo("0085_outcome_decision"), lastWithoutImpact),
  ).toThrow(`has no ${lastWithoutImpact}`);
});
