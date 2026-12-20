import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { parse } from "yaml";
import {
  behindNotice,
  type ChangeSet,
  type CheckRun,
  type Context,
  checkGeneratedFile,
  checkMigrations,
  collectChangeSet,
  commandsFor,
  drizzleConfig,
  exitCodeOf,
  jsonReport,
  mergeChanges,
  type Options,
  parseArguments,
  parseNameStatus,
  planSummary,
  type Result,
  renderTable,
  runChecks,
  summaryOf,
} from "./preflight.ts";
import {
  type Change,
  type CheckId,
  checkOrder,
  checks,
  ciCommandsPreflightLeavesToCi,
  formalPullRequestPaths,
  globPattern,
  matchesWorkflowPaths,
  plan,
} from "./preflight-rules.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("preflight.ts", import.meta.url));
const formalPaths = formalPullRequestPaths(root);

function modified(...paths: string[]): Change[] {
  return paths.map((path) => ({ path, kind: "modified" }));
}

function selectedIn(paths: Change[]): CheckId[] {
  return [...plan(paths, formalPaths).checks.keys()];
}

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function options(...argv: string[]): Options {
  const parsed = parseArguments(argv);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
}

async function runStubs(
  paths: string[],
  argv: string[] = [],
  failing: CheckId[] = [],
) {
  const ran: CheckId[] = [];
  const printed: string[] = [];
  const results = await runChecks(
    plan(modified(...paths), formalPaths),
    options(...argv),
    async (id): Promise<CheckRun> => {
      ran.push(id);
      return failing.includes(id)
        ? { passed: false, output: `${id} broke\n`, reason: "exited with 1" }
        : { passed: true, output: `${id} output\n` };
    },
    (text) => printed.push(text),
  );
  return {
    ran,
    results,
    printed: printed.join(""),
    status: (id: CheckId) => results.find((result) => result.id === id),
    exitCode: exitCodeOf(results),
    summary: summaryOf(results),
  };
}

function preflight(...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, INIT_CWD: root },
  });
}

test("a documentation page selects the docs build and the link test, but no server test and no formal", () => {
  for (const page of ["docs/index.md", "docs/guide/tasks.md"]) {
    const selection = plan(modified(page), formalPaths);
    expect([...selection.checks.keys()]).toEqual(["lint", "tests", "docs"]);
    expect(selection.tests).toEqual({
      projects: [],
      related: ["scripts/markdown-links.test.ts"],
    });
  }
});

test("a change to the server's domain code selects formal", () => {
  const path = "apps/server/src/domain/tasks.ts";
  expect(plan(modified(path), formalPaths).checks.get("formal")).toEqual([
    path,
  ]);
});

test("a path that no rule matches selects every check but formal, which follows formal.yml, and is named as the cause", () => {
  const selection = plan(modified("notes.txt"), formalPaths);
  expect([...selection.checks.keys()]).toEqual(
    checkOrder.filter((id) => id !== "formal"),
  );
  expect(selection.everything).toEqual(["notes.txt"]);
  expect(commandsFor("tests", selection, () => true)).toEqual(
    checks.tests.local,
  );
});

test("deleting a server source file runs the whole server test project", () => {
  const selection = plan(
    [{ path: "apps/server/src/domain/tasks.ts", kind: "deleted" }],
    formalPaths,
  );
  expect(selection.tests.projects).toContain("@resolay/server");
  expect(selection.tests.related).not.toContain(
    "apps/server/src/domain/tasks.ts",
  );
});

test("a rename selects the checks of both its old and its new path", () => {
  const selection = plan(
    [
      { path: "apps/web/src/old.ts", kind: "renamed" },
      { path: "packages/sdk/src/new.ts", kind: "renamed" },
    ],
    formalPaths,
  );
  expect(selection.checks.get("e2e")).toContain("apps/web/src/old.ts");
  expect(selection.checks.get("openapi")).toEqual(["packages/sdk/src/new.ts"]);
  expect(selection.tests.projects).toEqual(
    expect.arrayContaining(["@resolay/web", "@resolay/sdk"]),
  );
});

test("an empty change set selects nothing", () => {
  const selection = plan([], formalPaths);
  expect(selection.checks.size).toBe(0);
  expect(selection.tests).toEqual({ projects: [], related: [] });
  expect(planSummary(selection)).toBe(
    "Nothing to check: the change set is empty.",
  );
});

test("a server test helper runs the server tests that import it and the browser checks, not every check", () => {
  const path = "apps/server/test/receiver.ts";
  const selection = plan(modified(path), formalPaths);
  expect(selection.everything).toEqual([]);
  expect(selection.tests).toEqual({ projects: [], related: [path] });
  expect(selection.checks.has("e2e")).toBe(true);
  expect(selection.checks.has("openapi")).toBe(false);
  expect(plan([{ path, kind: "deleted" }], formalPaths).tests.projects).toEqual(
    ["@resolay/server"],
  );
});

test("the lockfile and the server's database test harness select every check and run every test", () => {
  for (const path of [
    "pnpm-lock.yaml",
    "apps/server/test/database.ts",
    "apps/server/test/postgres.global.ts",
    "apps/server/test/database.setup.ts",
    "apps/server/test/connection-budget.ts",
  ]) {
    const selection = plan(modified(path), formalPaths);
    expect(selection.everything).toEqual([path]);
    expect(commandsFor("tests", selection, () => true)).toEqual(
      checks.tests.local,
    );
    expect([...selection.checks.keys()]).toEqual(
      checkOrder.filter(
        (id) => id !== "formal" || matchesWorkflowPaths(path, formalPaths),
      ),
    );
  }
});

test("an edited e2e spec narrows e2e to that spec, and a renamed spec runs the whole suite", () => {
  expect(
    plan(modified("apps/web/e2e/inbox.spec.ts"), formalPaths).e2eSpecs,
  ).toEqual(["e2e/inbox.spec.ts"]);
  expect(
    plan(
      [
        { path: "apps/web/e2e/old.spec.ts", kind: "renamed" },
        { path: "apps/web/e2e/new.spec.ts", kind: "renamed" },
      ],
      formalPaths,
    ).e2eSpecs,
  ).toBeUndefined();
});

test("a captures spec runs the whole e2e suite, because pnpm e2e does not run the captures project", () => {
  expect(
    plan(modified("apps/web/e2e/captures.spec.ts"), formalPaths).e2eSpecs,
  ).toBeUndefined();
});

test("a change to the pinned MCP tool list runs the API check test that reads it", () => {
  expect(
    plan(modified("packages/mcp/tools.v0.4.0.json"), formalPaths).tests.related,
  ).toContain("scripts/api-check.test.ts");
});

test("a check that ran no test is reported as not run, never as passed", async () => {
  const results = await runChecks(
    plan(modified("scripts/push-latency.ts"), formalPaths),
    options("--only", "tests"),
    async () => ({
      passed: true,
      output: "No affected test files found\n",
      ranNothingBecause: "no test imports the changed files",
    }),
    () => {},
  );
  expect(results.find(({ id }) => id === "tests")).toMatchObject({
    status: "not run: unavailable",
    reason: "no test imports the changed files",
  });
  expect(exitCodeOf(results)).toBe(3);
});

test("--only runs the check that a named check needs", async () => {
  const run = await runStubs(
    ["apps/server/src/db/schema.ts"],
    ["--only", "migrations"],
  );
  expect(run.ran).toEqual(["typecheck", "migrations"]);
  expect(run.status("migrations")?.status).toBe("passed");
});

test("a path given to a run that is not on disk counts as deleted", () => {
  const { stdout } = preflight(
    "--json",
    "--skip",
    checkOrder.join(","),
    "apps/server/src/no-such-file.ts",
  );
  const report = JSON.parse(stdout);
  expect(report.changeSet.changes).toEqual([
    { path: "apps/server/src/no-such-file.ts", kind: "deleted" },
  ]);
  expect(report.exitCode).toBe(3);
});

test("every path that formal.yml runs on selects formal", () => {
  const samples = formalPaths
    .filter((glob) => !glob.startsWith("!"))
    .map((glob) => {
      const sample = glob
        .replaceAll("**", "deep/sample.ts")
        .replaceAll("*", "x");
      expect(globPattern(glob).test(sample), glob).toBe(true);
      return sample;
    });
  expect(samples.length).toBeGreaterThan(0);
  expect(
    samples.filter(
      (sample) => !selectedIn(modified(sample)).includes("formal"),
    ),
  ).toEqual([]);
});

test("a path that formal.yml does not run on does not select formal", () => {
  const outside = [
    "README.md",
    "docs/guide/tasks.md",
    "apps/web/src/main.tsx",
    "packages/sdk/src/client.ts",
    "scripts/check-comments.ts",
    "notes.txt",
  ];
  expect(
    outside.filter((path) => matchesWorkflowPaths(path, formalPaths)),
  ).toEqual([]);
  expect(
    outside.filter((path) => selectedIn(modified(path)).includes("formal")),
  ).toEqual([]);
});

const workflows = ["ci.yml", "formal.yml", "docs.yml"].map(
  (name) => `.github/workflows/${name}`,
);

function runStepsOf(workflow: string): string[] {
  const { jobs } = parse(readFileSync(join(root, workflow), "utf8")) as {
    jobs: Record<string, { steps?: { run?: string }[] }>;
  };
  return Object.values(jobs).flatMap(({ steps = [] }) =>
    steps.flatMap(({ run }) => {
      const first = run?.split("\n").find((line) => line.trim() !== "");
      return first === undefined ? [] : [first.trim()];
    }),
  );
}

const registeredCommands = [
  ...checkOrder.flatMap((id) => checks[id].ciCommands),
  ...ciCommandsPreflightLeavesToCi,
];

test("every run step of ci.yml, formal.yml, and docs.yml is a check's command or named as left to CI", () => {
  const known = new Set(registeredCommands);
  expect(
    workflows.flatMap((workflow) =>
      runStepsOf(workflow)
        .filter((command) => !known.has(command))
        .map((command) => `${workflow}: ${command}`),
    ),
  ).toEqual([]);
});

test("every command the checks or the left-to-CI list name is still a run step of those workflows", () => {
  const steps = new Set(workflows.flatMap(runStepsOf));
  expect(registeredCommands.filter((command) => !steps.has(command))).toEqual(
    [],
  );
});

test("a rename record yields both paths, a copy its new path, and a deletion stays a deletion", () => {
  expect(
    parseNameStatus(
      "R087\0old.ts\0new.ts\0C100\0source.ts\0copy.ts\0D\0gone.ts\0M\0kept.ts\0A\0fresh.ts\0",
    ),
  ).toEqual([
    { path: "old.ts", kind: "renamed" },
    { path: "new.ts", kind: "renamed" },
    { path: "copy.ts", kind: "added" },
    { path: "gone.ts", kind: "deleted" },
    { path: "kept.ts", kind: "modified" },
    { path: "fresh.ts", kind: "added" },
  ]);
});

test("a path changed in several places keeps its most conservative kind", () => {
  expect(
    mergeChanges([
      { path: "b.ts", kind: "modified" },
      { path: "b.ts", kind: "deleted" },
      { path: "a.ts", kind: "added" },
      { path: "a.ts", kind: "modified" },
      { path: "c.ts", kind: "modified" },
      { path: "c.ts", kind: "renamed" },
    ]),
  ).toEqual([
    { path: "a.ts", kind: "added" },
    { path: "b.ts", kind: "deleted" },
    { path: "c.ts", kind: "renamed" },
  ]);
});

const isolatedGit = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
};

function gitIn(directory: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd: directory,
    env: { ...process.env, ...isolatedGit },
    stdio: "pipe",
  });
}

function write(directory: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(directory, name), content);
  }
}

function repositoryOn(branch: string): string {
  const directory = temporaryDirectory("resolay-preflight-git-");
  gitIn(directory, "init", "--quiet", `--initial-branch=${branch}`);
  write(directory, {
    ".gitignore": "*.log\n",
    "removed.ts": "export const removed = 1;\n",
    "old name.ts": "export const moved = [\n  1,\n  2,\n  3,\n  4,\n];\n",
    "staged.ts": "export const staged = 1;\n",
    "unstaged.ts": "export const unstaged = 1;\n",
  });
  gitIn(directory, "add", "--all");
  gitIn(directory, "commit", "--quiet", "--message", "base");
  return directory;
}

test("the change set holds the commits since the merge base, staged, unstaged, and untracked files, but no ignored file", () => {
  const directory = repositoryOn("main");
  gitIn(directory, "switch", "--quiet", "--create", "feature");
  write(directory, { "committed.ts": "export const committed = 1;\n" });
  gitIn(directory, "add", "committed.ts");
  gitIn(directory, "rm", "--quiet", "removed.ts");
  gitIn(directory, "commit", "--quiet", "--message", "feature");
  gitIn(directory, "switch", "--quiet", "main");
  write(directory, { "main only.ts": "export const later = 1;\n" });
  gitIn(directory, "add", "main only.ts");
  gitIn(directory, "commit", "--quiet", "--message", "main moves on");
  gitIn(directory, "switch", "--quiet", "feature");
  gitIn(directory, "mv", "old name.ts", "new name.ts");
  write(directory, { "staged.ts": "export const staged = 2;\n" });
  gitIn(directory, "add", "staged.ts");
  write(directory, {
    "unstaged.ts": "export const unstaged = 2;\n",
    "untracked file.md": "# New\n",
    "debug.log": "ignored\n",
  });

  expect(collectChangeSet(directory, undefined)).toEqual({
    source: "git",
    base: "main",
    behind: 1,
    changes: [
      { path: "committed.ts", kind: "added" },
      { path: "new name.ts", kind: "renamed" },
      { path: "old name.ts", kind: "renamed" },
      { path: "removed.ts", kind: "deleted" },
      { path: "staged.ts", kind: "modified" },
      { path: "unstaged.ts", kind: "modified" },
      { path: "untracked file.md", kind: "added" },
    ],
  });
});

test("a branch behind its base gets a notice to merge, in the text and in --json, and keeps its exit code", () => {
  const directory = repositoryOn("main");
  gitIn(directory, "switch", "--quiet", "--create", "feature");
  write(directory, { "feature.ts": "export const feature = 1;\n" });
  gitIn(directory, "switch", "--quiet", "main");
  for (const name of ["one.ts", "two.ts"]) {
    write(directory, { [name]: "export const later = 1;\n" });
    gitIn(directory, "add", name);
    gitIn(directory, "commit", "--quiet", "--message", name);
  }
  gitIn(directory, "switch", "--quiet", "feature");
  const changeSet = collectChangeSet(directory, undefined);
  const notice =
    "HEAD is 2 commits behind main; CI tests the merge with main, so merge it and run preflight again before pushing.";
  expect(behindNotice(changeSet)).toBe(notice);
  const passed: Result[] = [
    { id: "lint", cost: "fast", why: [], status: "passed", durationMs: 1 },
  ];
  const report = jsonReport(
    changeSet,
    plan([], formalPaths),
    passed,
    exitCodeOf(passed),
    summaryOf(passed),
  );
  expect(report).toMatchObject({ notice, exitCode: 0 });

  gitIn(directory, "merge", "--quiet", "--no-edit", "main");
  const merged = collectChangeSet(directory, undefined);
  expect(merged).toMatchObject({ source: "git", behind: 0 });
  expect(behindNotice(merged)).toBeUndefined();
});

test("without a base to compare with, the change set is unknown and names the refs it tried", () => {
  const directory = repositoryOn("trunk");
  const guessed = collectChangeSet(directory, undefined);
  expect(guessed.source).toBe("unknown");
  expect(guessed.source === "unknown" && guessed.reason).toMatch(
    /origin\/main and main did not resolve/,
  );
  const given = collectChangeSet(directory, "release");
  expect(given.source === "unknown" && given.reason).toMatch(
    /release did not resolve/,
  );
});

test("every selected check that ran and passed gives exit code 0", async () => {
  const run = await runStubs(["scripts/check-comments.ts"]);
  expect(run.ran).toEqual(["lint", "typecheck", "tests"]);
  expect(run.exitCode).toBe(0);
  expect(run.summary).toBe("Passed: all 3 selected checks ran and passed.");
  expect(run.printed).not.toContain("lint output");
});

test("a failed check gives exit code 1, prints its output, and the later checks still run", async () => {
  const run = await runStubs(["scripts/check-comments.ts"], [], ["typecheck"]);
  expect(run.ran).toEqual(["lint", "typecheck", "tests"]);
  expect(run.exitCode).toBe(1);
  expect(run.printed).toContain("typecheck broke");
  expect(run.summary).toBe("Failed: 1 of 3 selected checks failed: typecheck.");
});

test("--fail-fast stops after a failure and reports the rest as skipped", async () => {
  const run = await runStubs(
    ["scripts/check-comments.ts"],
    ["--fail-fast"],
    ["lint"],
  );
  expect(run.ran).toEqual(["lint"]);
  expect(run.status("tests")).toMatchObject({
    status: "not run: skipped",
    reason: "stopped after a failure",
  });
  expect(run.summary).toBe(
    "Failed: 1 of 3 selected checks failed: lint. 2 did not run: typecheck, tests.",
  );
});

test("a heavy check that did not run gives exit code 3, and --heavy runs it", async () => {
  const spec = "apps/web/e2e/inbox.spec.ts";
  const fast = await runStubs([spec]);
  expect(fast.ran).toEqual(["lint", "typecheck"]);
  expect(fast.status("e2e")).toMatchObject({
    status: "not run: heavy",
    reason: "run it with --heavy",
  });
  expect(fast.exitCode).toBe(3);
  expect(fast.summary).toBe(
    "Incomplete: 4 of 6 selected checks did not run: build, e2e, captures, e2e-browsers. The other 2 passed.",
  );
  const heavy = await runStubs([spec], ["--heavy"]);
  expect(heavy.ran).toEqual([
    "lint",
    "typecheck",
    "build",
    "e2e",
    "captures",
    "e2e-browsers",
  ]);
  expect(heavy.exitCode).toBe(0);
});

test("a CI-only check never runs, even with --heavy or --only, and says CI runs it", async () => {
  for (const argv of [["--heavy"], ["--only", "image"]]) {
    const run = await runStubs(["docker/Dockerfile"], argv);
    expect(run.ran).not.toContain("image");
    expect(run.status("image")).toMatchObject({
      status: "not run: CI only",
      reason: "CI runs it",
    });
    expect(run.exitCode).toBe(3);
  }
});

test("a skipped check is reported as not run and never as passed", async () => {
  const skipped = await runStubs(
    ["scripts/check-comments.ts"],
    ["--skip", "tests"],
  );
  expect(skipped.ran).toEqual(["lint", "typecheck"]);
  expect(skipped.exitCode).toBe(3);
  expect(skipped.summary).toBe(
    "Incomplete: 1 of 3 selected checks did not run: tests. The other 2 passed.",
  );
  expect(renderTable(skipped.results)).toMatch(
    /^tests\s+scripts\/check-comments\.ts\s+fast\s+not run: skipped\s+-\n\s+skipped with --skip$/m,
  );
  const only = await runStubs(["scripts/check-comments.ts"], ["--only=lint"]);
  expect(only.ran).toEqual(["lint"]);
  expect(only.status("typecheck")).toMatchObject({
    status: "not run: skipped",
    reason: "not named in --only",
  });
});

test("a check whose needed check failed is unavailable and does not run", async () => {
  const run = await runStubs(
    ["apps/server/drizzle/0001_local_auth.sql"],
    [],
    ["typecheck"],
  );
  expect(run.ran).not.toContain("migrations");
  expect(run.status("migrations")?.status).toBe("not run: unavailable");
  expect(run.status("migrations")?.reason).toMatch(
    /^needs typecheck to pass first, .*and typecheck failed$/,
  );
  expect(run.exitCode).toBe(1);
});

test("a check that throws is failed with the error as its reason", async () => {
  const results = await runChecks(
    plan(modified("README.md"), formalPaths),
    options("--only", "lint"),
    async () => {
      throw new Error("pnpm is not installed");
    },
    () => {},
  );
  expect(results[0]).toMatchObject({
    id: "lint",
    status: "failed",
    reason: "pnpm is not installed",
  });
  expect(exitCodeOf(results)).toBe(1);
});

test("an empty change set exits 0 and says nothing was checked, not that anything passed", async () => {
  const run = await runStubs([]);
  expect(run.results).toEqual([]);
  expect(run.exitCode).toBe(0);
  expect(run.summary).toBe("Nothing to check: the change set is empty.");
});

test("an unknown option, an unknown check, or a missing value is a usage error with exit code 2", () => {
  for (const argv of [["--bogus"], ["--only", "lint,nope"], ["--base"]]) {
    const { status, stderr } = preflight(...argv);
    expect(status, argv.join(" ")).toBe(2);
    expect(stderr).toContain("Usage: pnpm preflight");
  }
  expect(preflight("--only", "nope").stderr).toMatch(/^Unknown check nope\./);
});

test("--plan with paths prints the checks, their costs, and why, runs nothing, and exits 0", () => {
  const { status, stdout } = preflight(
    "--plan",
    "apps/web/e2e/inbox.spec.ts",
    "docs/index.md",
  );
  expect(status).toBe(0);
  expect(stdout).toMatch(
    /^ {2}lint +fast +apps\/web\/e2e\/inbox\.spec\.ts, docs\/index\.md$/m,
  );
  expect(stdout).toMatch(/^ {2}e2e +heavy +apps\/web\/e2e\/inbox\.spec\.ts$/m);
  expect(stdout).toMatch(/^ +runs pnpm e2e e2e\/inbox\.spec\.ts$/m);
  expect(stdout).not.toMatch(/passed/i);
  expect(stdout.trimEnd().split("\n").at(-1)).toBe(
    "Planned 8 checks: 4 fast, 4 heavy, 0 CI only. Nothing ran.",
  );
});

test("--json prints one object with the change set, the plan, the results, the exit code, and the summary", async () => {
  const { status, stdout } = preflight("--plan", "--json", "notes.txt");
  expect(status).toBe(0);
  const report = JSON.parse(stdout);
  expect(Object.keys(report)).toEqual([
    "changeSet",
    "notice",
    "everything",
    "plan",
    "results",
    "exitCode",
    "summary",
  ]);
  expect(report.changeSet).toEqual({
    source: "arguments",
    changes: [{ path: "notes.txt", kind: "modified" }],
  });
  expect(report.everything).toEqual(["notes.txt"]);
  expect(report.plan[0]).toEqual({
    id: "lint",
    cost: "fast",
    why: ["notes.txt"],
  });
  expect(report.results).toEqual([]);

  const changeSet: ChangeSet = {
    source: "git",
    base: "origin/main",
    behind: 0,
    changes: modified("scripts/check-comments.ts"),
  };
  const selection = plan(changeSet.changes, formalPaths);
  const { results } = await runStubs(
    ["scripts/check-comments.ts"],
    ["--skip", "tests"],
    ["lint"],
  );
  expect(
    JSON.parse(
      JSON.stringify(
        jsonReport(
          changeSet,
          selection,
          results,
          exitCodeOf(results),
          summaryOf(results),
        ),
      ),
    ),
  ).toMatchObject({
    exitCode: 1,
    summary:
      "Failed: 1 of 3 selected checks failed: lint. 1 did not run: tests.",
    results: [
      {
        id: "lint",
        cost: "fast",
        why: ["scripts/check-comments.ts"],
        status: "failed",
        durationMs: expect.any(Number),
        reason: "exited with 1",
      },
      { id: "typecheck", status: "passed" },
      {
        id: "tests",
        status: "not run: skipped",
        reason: "skipped with --skip",
      },
    ],
  });
});

test("tests run whole projects once and the related files outside those projects, with CI's worker limit", () => {
  const selection = plan(
    [
      { path: "apps/web/src/gone.tsx", kind: "deleted" },
      { path: "scripts/check-comments.ts", kind: "modified" },
      { path: "scripts/not-written-yet.ts", kind: "added" },
    ],
    formalPaths,
  );
  const exists = (path: string) => existsSync(join(root, path));
  expect(commandsFor("tests", selection, exists)).toEqual([
    [
      "pnpm",
      "exec",
      "vitest",
      "run",
      "--project=@resolay/web",
      "--maxWorkers=3",
    ],
    [
      "pnpm",
      "exec",
      "vitest",
      "related",
      "--run",
      "--passWithNoTests",
      "--maxWorkers=3",
      "--project=!@resolay/web",
      "scripts/check-comments.ts",
    ],
  ]);
});

test("a change that selects every test runs CI's test command", () => {
  const selection = plan(modified("pnpm-lock.yaml"), formalPaths);
  expect(commandsFor("tests", selection, () => true)).toEqual([
    ["pnpm", "test", "--maxWorkers=3"],
  ]);
});

test("the browser matrix runs CI's playwright command once per browser", () => {
  const selection = plan(modified("apps/web/e2e/inbox.spec.ts"), formalPaths);
  expect(commandsFor("e2e-browsers", selection, () => true)).toEqual(
    ["firefox", "webkit"].map((browser) => [
      "pnpm",
      "--filter",
      "@resolay/web",
      "exec",
      "playwright",
      "test",
      "--project",
      browser,
    ]),
  );
});

function repositoryFingerprint(): Map<string, string> {
  const listing = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  return new Map(
    listing
      .split("\0")
      .filter((path) => path !== "")
      .map((path) => {
        const file = join(root, path);
        if (!existsSync(file)) return [path, "absent"];
        const hash = createHash("sha256").update(readFileSync(file));
        return [path, `${hash.digest("hex")} ${statSync(file).mtimeMs}`];
      }),
  );
}

function checkContext(): Context {
  return {
    root,
    scratch: temporaryDirectory("resolay-preflight-test-"),
    verbose: false,
    echo: () => {},
    children: new Set(),
    stopping: false,
  };
}

test("the openapi and MCP tool checks report drift with its fix and pass on a matching file, writing nothing into the repository", {
  timeout: 60_000,
}, async () => {
  const before = repositoryFingerprint();
  await Promise.all(
    (["openapi", "mcp-tools"] as const).map(async (id) => {
      const fix = checks[id].ciCommands[0];
      const elsewhere = temporaryDirectory("resolay-preflight-expected-");
      const drifted = join(elsewhere, "drifted.json");
      const matching = join(elsewhere, "matching.json");
      writeFileSync(drifted, "{}\n");
      const context = checkContext();
      const drift = await checkGeneratedFile(id, context, drifted);
      expect(drift.passed).toBe(false);
      expect(drift.reason).toContain(`Run ${fix}`);
      expect(drift.output).toContain(`Fix: ${fix}`);
      expect(drift.output).toContain("-{}");
      const [generated = ""] = readdirSync(context.scratch);
      copyFileSync(join(context.scratch, generated), matching);
      expect(await checkGeneratedFile(id, context, matching)).toMatchObject({
        passed: true,
      });
    }),
  );
  expect(repositoryFingerprint()).toEqual(before);
});

test("the migrations check passes drizzle-kit the settings of apps/server/drizzle.config.ts", async () => {
  const { default: config } = await import("../apps/server/drizzle.config.ts");
  expect(config).toMatchObject(drizzleConfig);
});

test.skipIf(!existsSync(join(root, "packages/schema/dist/index.js")))(
  "the migrations check reports the files drizzle-kit would add, writing nothing into the repository",
  { timeout: 60_000 },
  async () => {
    const before = repositoryFingerprint();
    const noMigrations = temporaryDirectory("resolay-preflight-no-migrations-");
    const [driftContext, realContext] = [checkContext(), checkContext()];
    const drift = await checkMigrations(driftContext, noMigrations);
    expect(drift.passed).toBe(false);
    expect(drift.output).toMatch(/^ {2}new 0000_\w+\.sql$/m);
    expect(drift.output).toMatch(/^ {2}new meta\/_journal\.json$/m);
    expect(drift.reason).toContain(
      "Run pnpm --filter @resolay/server db:generate",
    );
    await checkMigrations(realContext);
    expect(repositoryFingerprint()).toEqual(before);
  },
);

function preflightTemporaryDirectories(): string[] {
  return readdirSync(tmpdir()).filter((name) =>
    name.startsWith("resolay-preflight-"),
  );
}

test("an interrupted run stops its check, exits 130, and leaves the repository and the temporary directory as they were", {
  timeout: 60_000,
}, async () => {
  const before = repositoryFingerprint();
  const directoriesBefore = new Set(preflightTemporaryDirectories());
  const run = spawn(
    process.execPath,
    [script, "--only", "openapi,mcp-tools", "packages/schema/src/openapi.ts"],
    {
      cwd: root,
      env: { ...process.env, INIT_CWD: root },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const closed = once(run, "close");
  let output = "";
  await new Promise<void>((started) => {
    run.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output.includes("openapi ... ")) started();
    });
  });
  run.kill("SIGINT");
  const [code] = await closed;
  expect(code).toBe(130);
  expect(output).not.toMatch(/passed/i);
  expect(repositoryFingerprint()).toEqual(before);
  expect(
    preflightTemporaryDirectories().filter(
      (name) => !directoriesBefore.has(name),
    ),
  ).toEqual([]);
});
