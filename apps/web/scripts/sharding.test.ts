import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, test } from "vitest";

const web = resolve(import.meta.dirname, "..");
const root = resolve(web, "../..");

type BrowserCase = { id: string; project: string };

function browserCatalog() {
  const output = execFileSync(
    process.execPath,
    [
      "--conditions=@resolay/source",
      resolve(root, "node_modules/@playwright/test/cli.js"),
      "test",
      "--list",
      "--project=first run",
      "--project=workspace",
      "--reporter=./scripts/test-fixtures/shard-catalog.ts",
    ],
    {
      cwd: web,
      encoding: "utf8",
      env: { ...process.env, E2E_PART: "1/8" },
      timeout: 90_000,
    },
  );
  return JSON.parse(output) as {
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

test("browser lanes cover each workspace case once and keep setup and case order", () => {
  const { catalog, lanes } = browserCatalog();
  const setup = catalog.filter((entry) => entry.project === "workspace setup");
  const firstRun = catalog.filter((entry) => entry.project === "first run");
  expect(setup.length).toBeGreaterThan(0);
  expect(firstRun.length).toBeGreaterThan(0);
  expect(lanes).toHaveLength(16);
  for (const [index, lane] of lanes.entries()) {
    expect(lane.filter((entry) => entry.project === "workspace setup")).toEqual(
      setup,
    );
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
  expectPartition(vitestCatalog(), ["1/3", "2/3", "3/3"].map(vitestCatalog));
}, 30_000);
