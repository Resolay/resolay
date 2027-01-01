import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { z } from "zod";
import { migrationsFolder } from "./migrations-folder.ts";

const Impact = z.strictObject({
  data: z.enum(["none", "backfill", "rewrite", "delete"]),
  rewrites: z.array(z.string().regex(/^[a-z_][a-z0-9_]*$/, "Not a table name")),
  rollback: z.strictObject({
    oldest: z
      .string()
      .regex(/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/, "Not a release as X.Y.Z"),
    breaksWhen: z.array(z.string().trim().min(1, "Empty sentence")),
  }),
});

function contentProblems(text: string): string[] {
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch {
    return ["not valid JSON"];
  }
  const issues = Impact.safeParse(content).error?.issues ?? [];
  return issues.map(({ path, message }) =>
    [...path, message].map(String).join(": "),
  );
}

function impactProblems(folder: string): string[] {
  const { entries } = JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8"),
  ) as { entries: { tag: string }[] };
  const needed = entries
    .filter(({ tag }) => tag >= "0087")
    .map(({ tag }) => `${tag}.impact.json`);
  const present = readdirSync(folder).filter((name) =>
    name.endsWith(".impact.json"),
  );
  return [...new Set([...needed, ...present])].flatMap((name) => {
    if (!present.includes(name)) return [`${name}: missing`];
    if (!needed.includes(name))
      return [`${name}: meta/_journal.json has no such tag from 0087 on`];
    return contentProblems(readFileSync(join(folder, name), "utf8")).map(
      (problem) => `${name}: ${problem}`,
    );
  });
}

const valid = {
  data: "none",
  rewrites: ["workspace"],
  rollback: { oldest: "0.30.0", breaksWhen: ["A task has two owners."] },
};

function problemsWith(files: Record<string, unknown>): string[] {
  const folder = mkdtempSync(join(tmpdir(), "resolay-impact-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, "meta"));
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ entries: [{ tag: "0086_old" }, { tag: "0087_new" }] }),
  );
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(
      join(folder, name),
      typeof content === "string" ? content : JSON.stringify(content),
    );
  }
  return impactProblems(folder);
}

test("every migration from 0087 on declares its impact in a valid file", () => {
  expect(impactProblems(migrationsFolder)).toEqual([]);
});

test("a migration from 0087 on needs a file and an earlier one does not", () => {
  expect(problemsWith({ "0087_new.impact.json": valid })).toEqual([]);
  expect(problemsWith({})).toEqual(["0087_new.impact.json: missing"]);
});

test.for(["0086_old", "0087_renamed"])(
  "a file for %s has no migration that needs it",
  (tag) => {
    expect(
      problemsWith({
        "0087_new.impact.json": valid,
        [`${tag}.impact.json`]: valid,
      }),
    ).toEqual([
      `${tag}.impact.json: meta/_journal.json has no such tag from 0087 on`,
    ]);
  },
);

const { rollback } = valid;

test.for<[string, unknown]>([
  ["not valid JSON", "{"],
  ['Unrecognized key: "note"', { ...valid, note: "" }],
  ["data: Invalid option", { ...valid, data: "update" }],
  ["rewrites: Invalid input", { ...valid, rewrites: undefined }],
  ["rewrites: 0: Not a table name", { ...valid, rewrites: ["all tables"] }],
  [
    'rollback: Unrecognized key: "newest"',
    { ...valid, rollback: { ...rollback, newest: "0.31.0" } },
  ],
  [
    "rollback: oldest: Not a release as X.Y.Z",
    { ...valid, rollback: { ...rollback, oldest: "v0.30" } },
  ],
  [
    "rollback: breaksWhen: 0: Empty sentence",
    { ...valid, rollback: { ...rollback, breaksWhen: [" "] } },
  ],
])("an invalid file is refused with %s", ([problem, content]) => {
  expect(problemsWith({ "0087_new.impact.json": content })).toEqual([
    expect.stringContaining(`0087_new.impact.json: ${problem}`),
  ]);
});
