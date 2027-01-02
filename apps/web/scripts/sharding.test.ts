import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const web = resolve(import.meta.dirname, "..");
const root = resolve(web, "../..");

type BrowserCase = { id: string; name: string; project: string };

const pullRequestList = "e2e/pull-request.txt";

async function browserCatalog(parts: number, options: string[]) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--conditions=@resolay/source",
      resolve(root, "node_modules/@playwright/test/cli.js"),
      "test",
      "--list",
      "--project=first run",
      "--project=workspace",
      "--reporter=./scripts/test-fixtures/shard-catalog.ts",
      `--shard=1/${parts * 2}`,
      ...options,
    ],
    {
      cwd: web,
      maxBuffer: 16 * 1024 ** 2,
      env: { ...process.env, E2E_PART: `1/${parts}` },
      timeout: 90_000,
    },
  );
  return JSON.parse(stdout) as {
    catalog: BrowserCase[];
    lanes: BrowserCase[][];
  };
}

function expectPartition(catalog: string[], lanes: string[][]) {
  expect(catalog.length).toBeGreaterThan(0);
  expect(new Set(catalog).size).toBe(catalog.length);
  const entries = lanes.flat();
  const expected = new Set(catalog);
  const seen = new Set<string>();
  for (const entry of entries) {
    expect(expected.has(entry), `Unexpected catalog entry: ${entry}`).toBe(
      true,
    );
    expect(seen.has(entry), `Duplicate catalog entry: ${entry}`).toBe(false);
    seen.add(entry);
  }
  expect(
    catalog.filter((entry) => !seen.has(entry)),
    "Missing catalog entries",
  ).toEqual([]);
}

test.concurrent.for([
  ["the full checks", 5, []],
  ["a pull request", 2, [`--test-list=${pullRequestList}`]],
] as const)(
  "browser lanes of %s cover each case once and keep setup and case order",
  { timeout: 100_000 },
  async ([, parts, options]) => {
    const { catalog, lanes } = await browserCatalog(parts, [...options]);
    const setup = catalog.filter(
      (entry) => entry.project === "workspace setup",
    );
    const firstRun = catalog.filter((entry) => entry.project === "first run");
    expect(setup.length).toBeGreaterThan(0);
    expect(firstRun.length).toBeGreaterThan(0);
    expect(lanes).toHaveLength(parts * 2);
    for (const [index, lane] of lanes.entries()) {
      expect(
        lane.filter((entry) => entry.project === "workspace setup"),
      ).toEqual(setup);
      expect(lane.filter((entry) => entry.project === "first run")).toEqual(
        index === 0 ? firstRun : [],
      );
      const entries = new Set(lane.map((entry) => entry.id));
      expect(lane).toEqual(catalog.filter((entry) => entries.has(entry.id)));
    }
    const ids = (cases: BrowserCase[]) =>
      cases
        .filter((entry) => entry.project !== "workspace setup")
        .map((entry) => entry.id);
    expectPartition(ids(catalog), lanes.map(ids));
  },
);

test.concurrent("a pull request runs 100 to 150 browser cases, and each line of its list names one", async () => {
  const lines = readFileSync(resolve(web, pullRequestList), "utf8")
    .trim()
    .split("\n");
  const { catalog } = await browserCatalog(1, [
    `--test-list=${pullRequestList}`,
  ]);
  const cases = catalog.filter((entry) => entry.project !== "workspace setup");
  expect(
    cases.map(({ project, name }) => `[${project}] › ${name}`).sort(),
  ).toEqual(lines.sort());
  expect(cases.length).toBeGreaterThanOrEqual(100);
  expect(cases.length).toBeLessThanOrEqual(150);
}, 100_000);

function vitestCatalog(shard?: string) {
  const output = execFileSync(
    process.execPath,
    [
      resolve(root, "node_modules/vitest/vitest.mjs"),
      "list",
      "--filesOnly",
      "--json",
      ...(shard ? [`--shard=${shard}`] : []),
    ],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  const files = JSON.parse(output) as { file: string; projectName?: string }[];
  return files.map(({ file, projectName }) => `${projectName ?? ""} ${file}`);
}

test("Vitest lanes cover each file in the configured projects once", () => {
  expectPartition(vitestCatalog(), ["1/2", "2/2"].map(vitestCatalog));
}, 30_000);
