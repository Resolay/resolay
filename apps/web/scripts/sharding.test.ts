import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import Shard from "./shard.ts";

const web = resolve(import.meta.dirname, "..");
const root = resolve(web, "../..");

type BrowserCase = { id: string; line: string; project: string };

const pullRequestList = "e2e/pull-request.txt";
const pullRequestLines = readFileSync(resolve(web, pullRequestList), "utf8")
  .trim()
  .split("\n");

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

async function expectBrowserLanes(parts: number, options: string[] = []) {
  const { catalog, lanes } = await browserCatalog(parts, options);
  const setup = catalog.filter((entry) => entry.project === "workspace setup");
  const firstRun = catalog.filter((entry) => entry.project === "first run");
  expect(setup.length).toBeGreaterThan(0);
  expect(firstRun.length).toBeGreaterThan(0);
  expect(lanes).toHaveLength(parts * 2);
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
  const cases = (entries: BrowserCase[]) =>
    entries.filter((entry) => entry.project !== "workspace setup");
  const ids = (entries: BrowserCase[]) => cases(entries).map(({ id }) => id);
  expectPartition(ids(catalog), lanes.map(ids));
  return cases(catalog);
}

test.concurrent("browser lanes of the full checks cover each case once and keep setup and case order", async () => {
  await expectBrowserLanes(5);
}, 100_000);

test.concurrent("browser lanes of a pull request cover each case once, 100 to 150 in all, and each line of its list names one", async () => {
  const cases = await expectBrowserLanes(2, [`--test-list=${pullRequestList}`]);
  expect(cases.map(({ line }) => line).sort()).toEqual(
    pullRequestLines.toSorted(),
  );
  expect(cases.length).toBeGreaterThanOrEqual(100);
  expect(cases.length).toBeLessThanOrEqual(150);
}, 100_000);

test.concurrent("changed spec files add all their cases to a pull request once, also those of the acceptance project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "changed-specs-"));
  try {
    const list = join(dir, "list.txt");
    const added = ["first-run", "inbox", "keyboard-only"];
    writeFileSync(
      list,
      [...pullRequestLines, ...added.map((name) => `${name}.spec.ts`)].join(
        "\n",
      ),
    );
    const lines = (
      await expectBrowserLanes(2, [
        "--project=acceptance",
        `--test-list=${list}`,
      ])
    ).map(({ line }) => line);
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines).toEqual(expect.arrayContaining(pullRequestLines));
    const extra = lines.filter((line) => !pullRequestLines.includes(line));
    expect(
      new Set(extra.map((line) => line.split(" › ", 2).join(" "))),
    ).toEqual(
      new Set([
        "[workspace] inbox.spec.ts",
        "[acceptance] keyboard-only.spec.ts",
      ]),
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
}, 100_000);

const reported = (path: string[]) => ({ titlePath: () => ["", ...path] });

test.each([
  ["a listed case", "signs in", "skipped", { status: "failed" }],
  ["a listed case", "signs in", "passed", undefined],
  ["another case of a changed file", "signs out", "skipped", undefined],
] as const)(
  "%s, %s, that %s ends the run with %o",
  async (_, title, status, end) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const reporter = Object.assign(new Shard(), {
      listed: ["[workspace] › in.spec.ts › signs in", "in.spec.ts"],
    });
    reporter.onTestEnd(reported(["workspace", "in.spec.ts", title]), {
      status,
    });
    expect(await reporter.onEnd()).toEqual(end);
    expect(error).toHaveBeenCalledTimes(end ? 1 : 0);
    error.mockRestore();
  },
);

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
