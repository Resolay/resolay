import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, expect, onTestFinished, test, vi } from "vitest";
import { parse } from "yaml";
import {
  behindNotice,
  type ChangeSet,
  type CheckRun,
  type Context,
  checkApi,
  checkE2eInCompose,
  checkGeneratedFile,
  checkMigrations,
  checkRunner,
  collectChangeSet,
  commandsFor,
  exitCodeOf,
  jsonReport,
  mergeChanges,
  missingFilterPackages,
  nameStatusRecords,
  type Options,
  parseArguments,
  parseNameStatus,
  planSummary,
  type Result,
  renderPlan,
  renderTable,
  runChecks,
  runCommands,
  stopChildren,
  stopRun,
  summaryOf,
  whyApiCheckCannotCompare,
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
  planForUnknownChange,
  readFormalPaths,
} from "./preflight-rules.ts";

vi.setConfig({ testTimeout: 30_000 });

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
        ? {
            outcome: "failed",
            output: `${id} broke\n`,
            reason: "exited with 1",
          }
        : { outcome: "passed", output: `${id} output\n` };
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

test("a path that no rule matches selects every check, formal included, and is named as the cause", () => {
  const selection = plan(modified("notes.txt"), formalPaths);
  expect([...selection.checks.keys()]).toEqual(checkOrder);
  expect(selection.everything).toEqual(["notes.txt"]);
  expect(commandsFor("tests", selection, () => true)).toEqual(
    checks.tests.local,
  );
});

test("every file under apps/web/e2e that is not a spec, such as api.ts, selects every check, formal included, and keeps e2e whole", () => {
  const spec = "apps/web/e2e/inbox.spec.ts";
  for (const path of [
    "apps/web/e2e/api.ts",
    "apps/web/e2e/acceptance/screens.ts",
    "apps/web/e2e/global-setup.ts",
    "apps/web/e2e/workspace.setup.ts",
    "apps/web/playwright.config.ts",
  ]) {
    const selection = plan(modified(path), formalPaths);
    expect(selection.everything, path).toEqual([path]);
    expect([...selection.checks.keys()], path).toEqual(checkOrder);
    expect(plan(modified(path, spec), formalPaths).e2eSpecs).toBeUndefined();
  }
  expect(plan(modified(spec), formalPaths).everything).toEqual([]);
  expect(plan(modified(spec, "docs/index.md"), formalPaths).e2eSpecs).toEqual([
    "e2e/inbox.spec.ts",
  ]);
});

test("every product source path selects the CI-only image, compose smoke, and agent checks, which run the built product", () => {
  const ciOnly = ["image", "compose-smoke", "agent-e2e", "agent-outage"];
  for (const path of [
    "apps/server/src/routes/tasks.ts",
    "apps/web/src/main.tsx",
    "apps/web/index.html",
    "apps/web/e2e/inbox.spec.ts",
    "packages/schema/src/index.ts",
    "packages/sdk/src/client.ts",
    "packages/mcp/src/tools.ts",
    "packages/cli/src/main.ts",
  ]) {
    expect(selectedIn(modified(path)), path).toEqual(
      expect.arrayContaining(ciOnly),
    );
  }
  for (const path of [
    "docs/index.md",
    "scripts/check-comments.ts",
    "apps/server/test/receiver.ts",
  ]) {
    expect(
      selectedIn(modified(path)).filter((id) => ciOnly.includes(id)),
      path,
    ).toEqual([]);
  }
});

test("a change to the MCP or CLI package selects the browser checks, and no host build, because the e2e image builds the app", () => {
  for (const path of [
    "packages/mcp/src/tools.ts",
    "packages/cli/src/main.ts",
  ]) {
    expect(selectedIn(modified(path)), path).toEqual(
      expect.arrayContaining(["e2e", "captures", "e2e-browsers"]),
    );
    expect(selectedIn(modified(path)), path).not.toContain("build");
  }
});

test("the authentik checklist scripts select e2e, because the checklist spec imports and runs them", () => {
  for (const path of [
    "scripts/authentik-checklist.ts",
    "scripts/authentik-checklist-login.ts",
  ]) {
    expect(selectedIn(modified(path)), path).toEqual(
      expect.arrayContaining(["e2e"]),
    );
  }
  expect(selectedIn(modified("scripts/push-latency.ts"))).not.toContain("e2e");
});

test("without a readable paths list in formal.yml, every changed path selects formal and the plan says why", () => {
  const missing = temporaryDirectory("resolay-preflight-root-");
  const withoutPaths = temporaryDirectory("resolay-preflight-root-");
  const folderInstead = temporaryDirectory("resolay-preflight-root-");
  mkdirSync(join(withoutPaths, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(withoutPaths, ".github/workflows/formal.yml"),
    "on:\n  push:\n    branches: [main]\n",
  );
  mkdirSync(join(folderInstead, ".github/workflows/formal.yml"), {
    recursive: true,
  });
  const changes = modified("docs/index.md", "README.md");
  for (const workflowRoot of [missing, withoutPaths, folderInstead]) {
    const selection = plan(changes, readFormalPaths(workflowRoot));
    const [why = "", ...paths] = selection.checks.get("formal") ?? [];
    expect(why).toMatch(
      /^every path selects formal, because \.github\/workflows\/formal\.yml could not be read: \S/,
    );
    expect(paths).toEqual(["docs/index.md", "README.md"]);
    expect(
      renderPlan({ source: "arguments", changes }, selection, () => true),
    ).toMatch(/^ {2}formal +heavy +every path selects formal, because /m);
  }
  expect(plan(changes, formalPaths).checks.has("formal")).toBe(false);
});

test("when the change deletes a file, an added source file runs its whole test projects, because the two may be a move", () => {
  const moved = plan(
    [
      { path: "apps/server/src/a.ts", kind: "deleted" },
      { path: "packages/sdk/src/a.ts", kind: "added" },
    ],
    formalPaths,
  );
  expect(moved.tests.projects).toEqual(
    expect.arrayContaining([
      "@resolay/sdk",
      "@resolay/mcp",
      "@resolay/server",
      "@resolay/web",
    ]),
  );
  expect(moved.tests.related).not.toContain("packages/sdk/src/a.ts");
  expect(
    plan([{ path: "packages/sdk/src/a.ts", kind: "added" }], formalPaths).tests,
  ).toEqual({ projects: [], related: ["packages/sdk/src/a.ts"] });
});

test("a file that a check runs or reads selects that check", () => {
  const selectedBy = (path: string) => selectedIn(modified(path));
  expect(selectedBy("scripts/api-check.ts")).toContain("api-check");
  for (const path of [
    "scripts/agent-e2e.ts",
    "scripts/agent-common.ts",
    "scripts/agent-e2e-stack.sh",
    "docker/compose.agent-e2e.yaml",
  ]) {
    expect(selectedBy(path), path).toEqual(
      expect.arrayContaining(["agent-e2e", "agent-outage"]),
    );
  }
  expect(selectedBy("apps/server/drizzle/meta/_journal.json")).toEqual(
    expect.arrayContaining([
      "migrations",
      "e2e",
      "captures",
      "e2e-browsers",
      "image",
    ]),
  );
  expect(selectedBy("apps/web/scripts/failure-artifacts.ts")).toContain("e2e");
  expect(selectedBy("scripts/formal-checks.ts")).toContain("formal");
  expect(selectedBy("scripts/compose-smoke.sh")).toContain("compose-smoke");
  expect(selectedBy("scripts/upgrade-seed.ts")).toContain("image");
  expect(selectedBy("docker/Dockerfile")).toContain("image");
});

test("a migration selects the CI-only compose smoke and agent checks, because they start the built product, which migrates its database", () => {
  expect(
    selectedIn(modified("apps/server/drizzle/0001_local_auth.sql")),
  ).toEqual(
    expect.arrayContaining(["compose-smoke", "agent-e2e", "agent-outage"]),
  );
});

test("a path with a newline in its name still matches the globs of its folder", () => {
  const formal = plan(modified("formal/model\nnotes.tla"), formalPaths);
  expect(formal.everything).toEqual([]);
  expect([...formal.checks.keys()]).toEqual(["lint", "tests", "formal"]);
  const server = plan(modified("apps/server/src/new\nfile.ts"), formalPaths);
  expect(server.everything).toEqual([]);
  expect(server.checks.has("openapi")).toBe(true);
  expect(server.checks.has("formal")).toBe(true);
});

test("a narrowed e2e run passes Playwright a filter that matches only the changed spec, even with brackets in its name", () => {
  const spec = "apps/web/e2e/inbo[x].spec.ts";
  const selection = plan(modified(spec), formalPaths);
  const [command = []] = commandsFor("e2e", selection, () => true);
  expect(command.slice(0, -1)).toEqual(checks.e2e.local[0]);
  const filter = new RegExp(command.at(-1) ?? "", "gi");
  const matches = (file: string) => {
    filter.lastIndex = 0;
    return filter.test(join(root, file));
  };
  expect(matches(spec)).toBe(true);
  expect(matches("apps/web/e2e/inbox.spec.ts")).toBe(false);
  expect(matches("apps/web/e2e/old-inbo[x].spec.ts")).toBe(false);
  expect(matches("apps/web/e2e/inbo[x].spec.ts.orig")).toBe(false);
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
    expect([...selection.checks.keys()]).toEqual(checkOrder);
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

test("a test run for a file that no test imports ran no test, so it is reported as not run, never as passed", {
  timeout: 60_000,
}, async () => {
  const selection = plan(modified("scripts/push-latency.ts"), formalPaths);
  const results = await runChecks(
    selection,
    options("--only", "tests"),
    checkRunner(selection, checkContext(), (path) =>
      existsSync(join(root, path)),
    ),
    () => {},
  );
  expect(results.filter(({ id }) => id === "tests")).toEqual([
    expect.objectContaining({
      status: "not run: unavailable",
      reason:
        "no test imports the changed files, so vitest ran no test; CI runs every test",
    }),
  ]);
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
  ];
  expect(
    outside.filter((path) => matchesWorkflowPaths(path, formalPaths)),
  ).toEqual([]);
  expect(
    outside.filter((path) => selectedIn(modified(path)).includes("formal")),
  ).toEqual([]);
});

type Workflow = {
  file: string;
  jobs: Record<string, { steps?: { run?: string }[] }>;
};

const workflows: Workflow[] = ["ci.yml", "formal.yml", "docs.yml"].map(
  (name) => {
    const file = `.github/workflows/${name}`;
    return { file, jobs: parse(readFileSync(join(root, file), "utf8")).jobs };
  },
);

function runLinesOf({ jobs }: Workflow): string[] {
  return Object.values(jobs).flatMap(({ steps = [] }) =>
    steps.flatMap(({ run = "" }) =>
      run
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    ),
  );
}

const registeredCommands = [
  ...checkOrder.flatMap((id) => checks[id].ciCommands),
  ...ciCommandsPreflightLeavesToCi,
];

function uncoveredCiLines(of: readonly Workflow[]): string[] {
  const known = new Set(registeredCommands);
  return of.flatMap((workflow) =>
    runLinesOf(workflow)
      .filter((line) => !known.has(line))
      .map((line) => `${workflow.file}: ${line}`),
  );
}

test("every line of every run step of ci.yml, formal.yml, and docs.yml is a check's command or named as left to CI", () => {
  expect(uncoveredCiLines(workflows)).toEqual([]);
});

test("a line appended to an existing run step is reported as not covered", () => {
  const appended = structuredClone(workflows);
  const step = Object.values(appended[0]?.jobs ?? {})
    .flatMap(({ steps = [] }) => steps)
    .find(({ run }) => run === "pnpm lint");
  expect(step).toBeDefined();
  if (step !== undefined) step.run = "pnpm lint\nnode scripts/new-gate.ts\n";
  expect(uncoveredCiLines(appended)).toEqual([
    ".github/workflows/ci.yml: node scripts/new-gate.ts",
  ]);
});

test("every command the checks or the left-to-CI list name is still a line of a run step of those workflows", () => {
  const lines = new Set(workflows.flatMap(runLinesOf));
  expect(registeredCommands.filter((command) => !lines.has(command))).toEqual(
    [],
  );
});

test("every script file that a run step of those workflows names is an input of some check", () => {
  const scripts = [
    ...new Set(
      workflows
        .flatMap(runLinesOf)
        .flatMap(
          (line) => line.match(/[\w./-]*scripts\/[\w.-]+\.(?:sh|ts)/g) ?? [],
        ),
    ),
  ];
  expect(scripts).toEqual(
    expect.arrayContaining([
      "scripts/compose-smoke.sh",
      "apps/web/scripts/failure-artifacts.ts",
    ]),
  );
  expect(scripts.filter((path) => !existsSync(join(root, path)))).toEqual([]);
  expect(
    scripts.filter(
      (path) =>
        !checkOrder.some((id) =>
          checks[id].inputs.some((glob) => globPattern(glob).test(path)),
        ),
    ),
  ).toEqual([]);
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

test("name-status records keep git's status, with two paths for a rename or a copy and one for anything else", () => {
  expect(
    nameStatusRecords(
      "R087\0old.ts\0new.ts\0C100\0source.ts\0copy.ts\0T\0link.md\0M\0kept.ts\0",
    ),
  ).toEqual([
    { status: "R087", paths: ["old.ts", "new.ts"] },
    { status: "C100", paths: ["source.ts", "copy.ts"] },
    { status: "T", paths: ["link.md"] },
    { status: "M", paths: ["kept.ts"] },
  ]);
});

test("a change to what decides the CI scope selects every heavy and CI-only check that CI may skip, and another workflow does not", () => {
  const skippable: CheckId[] = [
    "e2e",
    "captures",
    "e2e-browsers",
    "image",
    "compose-smoke",
    "agent-e2e",
    "agent-outage",
  ];
  const scopeStepReads: string[] = [];
  const read = (file: string) => {
    if (scopeStepReads.includes(file)) return;
    scopeStepReads.push(file);
    for (const [, imported] of readFileSync(join(root, file), "utf8").matchAll(
      /from "\.\/([\w.-]+\.ts)"/g,
    )) {
      read(`scripts/${imported}`);
    }
  };
  read("scripts/ci-scope.ts");
  expect(scopeStepReads).toEqual(
    expect.arrayContaining([
      "scripts/preflight.ts",
      "scripts/preflight-rules.ts",
      "scripts/api-check.ts",
    ]),
  );
  for (const path of [...scopeStepReads, ".github/workflows/ci.yml"]) {
    expect(selectedIn(modified(path)), path).toEqual(
      expect.arrayContaining(skippable),
    );
  }
  expect(selectedIn(modified(".github/workflows/docs.yml"))).not.toContain(
    "e2e",
  );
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

const gitHome = mkdtempSync(join(tmpdir(), "resolay-preflight-git-home-"));
afterAll(() => rmSync(gitHome, { recursive: true, force: true }));
const emptyGlobalConfig = join(gitHome, "empty.gitconfig");
writeFileSync(emptyGlobalConfig, "");

function gitEnvironment(globalConfig: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    ),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_CONFIG_HOME: gitHome,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.test",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.test",
  };
}

const isolatedGit = gitEnvironment(emptyGlobalConfig);

function gitIn(directory: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd: directory,
    env: isolatedGit,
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

  expect(collectChangeSet(directory, "main", isolatedGit)).toEqual({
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
  const changeSet = collectChangeSet(directory, "main", isolatedGit);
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
  const merged = collectChangeSet(directory, "main", isolatedGit);
  expect(merged).toMatchObject({ source: "git", behind: 0 });
  expect(behindNotice(merged)).toBeUndefined();
});

test("without --base the change set compares only with origin/main, and a local main alone leaves it unknown", () => {
  const directory = repositoryOn("main");
  gitIn(directory, "switch", "--quiet", "--create", "feature");
  write(directory, { "feature.ts": "export const feature = 1;\n" });
  const guessed = collectChangeSet(directory, undefined, isolatedGit);
  expect(guessed.source).toBe("unknown");
  expect(guessed.source === "unknown" && guessed.reason).toMatch(
    /^no commit to compare with, origin\/main did not resolve; /,
  );
  const given = collectChangeSet(directory, "release", isolatedGit);
  expect(given.source === "unknown" && given.reason).toBe(
    "no commit to compare with, release did not resolve",
  );
  expect(collectChangeSet(directory, "main", isolatedGit)).toMatchObject({
    source: "git",
    changes: [{ path: "feature.ts", kind: "added" }],
  });
});

test("without --base the change set compares with the remote-tracking origin/main, never with a local branch named origin/main", () => {
  const directory = repositoryOn("main");
  gitIn(directory, "branch", "origin/main");
  expect(collectChangeSet(directory, undefined, isolatedGit)).toMatchObject({
    source: "unknown",
    reason: expect.stringMatching(
      /^no commit to compare with, origin\/main did not resolve; /,
    ),
  });

  gitIn(directory, "update-ref", "refs/remotes/origin/main", "main");
  gitIn(directory, "switch", "--quiet", "--create", "elsewhere");
  write(directory, { "elsewhere.ts": "export const elsewhere = 1;\n" });
  gitIn(directory, "add", "elsewhere.ts");
  gitIn(directory, "commit", "--quiet", "--message", "elsewhere");
  gitIn(directory, "branch", "--force", "origin/main", "elsewhere");
  gitIn(directory, "switch", "--quiet", "--create", "feature", "main");
  write(directory, { "feature.ts": "export const feature = 1;\n" });
  gitIn(directory, "add", "feature.ts");
  gitIn(directory, "commit", "--quiet", "--message", "feature");
  expect(collectChangeSet(directory, undefined, isolatedGit)).toEqual({
    source: "git",
    base: "origin/main",
    behind: 0,
    changes: [{ path: "feature.ts", kind: "added" }],
  });
});

test("the change set reads git with the environment it is given, so a global excludes file hides an untracked file only where that environment names it", () => {
  const directory = repositoryOn("main");
  write(directory, { "private notes.md": "# Notes\n" });
  const excludes = join(gitHome, "excludes");
  writeFileSync(excludes, "private notes.md\n");
  const excludingConfig = join(gitHome, "excluding.gitconfig");
  writeFileSync(excludingConfig, `[core]\n\texcludesFile = ${excludes}\n`);
  expect(
    collectChangeSet(directory, "main", gitEnvironment(excludingConfig)),
  ).toMatchObject({ source: "git", changes: [] });
  expect(collectChangeSet(directory, "main", isolatedGit)).toMatchObject({
    source: "git",
    changes: [{ path: "private notes.md", kind: "added" }],
  });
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
  const helper = "apps/server/test/receiver.ts";
  const fast = await runStubs([helper]);
  expect(fast.ran).toEqual(["lint", "typecheck", "tests"]);
  expect(fast.status("e2e")).toMatchObject({
    status: "not run: heavy",
    reason: "run it with --heavy",
  });
  expect(fast.exitCode).toBe(3);
  expect(fast.summary).toBe(
    "Incomplete: 3 of 6 selected checks did not run: e2e, captures, e2e-browsers. The other 3 passed.",
  );
  const heavy = await runStubs([helper], ["--heavy"]);
  expect(heavy.ran).toEqual(["lint", "typecheck", "tests", "e2e"]);
  expect(heavy.status("e2e")?.status).toBe("passed");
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
  expect(stdout).toContain(
    String.raw`runs bash scripts/e2e-compose.sh '(^|/)e2e/inbox\.spec\.ts$'`,
  );
  expect(stdout).not.toMatch(/passed/i);
  expect(stdout.trimEnd().split("\n").at(-1)).toBe(
    "Planned 11 checks: 4 fast, 1 heavy, 6 CI only. Nothing ran.",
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
      { path: "scripts/not-written-yet.ts", kind: "modified" },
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

test("every pnpm --filter command that preflight runs fails when the filter matches no package", () => {
  const filtered = checkOrder
    .flatMap((id) => checks[id].local)
    .filter((argv) => argv.includes("--filter"));
  expect(filtered.length).toBeGreaterThan(0);
  expect(
    filtered.filter((argv) => !argv.includes("--fail-if-no-match")),
  ).toEqual([]);
});

function workspaceFixture(packages: Record<string, string>): string {
  const directory = temporaryDirectory("resolay-preflight-workspace-");
  const { scripts } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ name: "resolay", private: true, scripts }),
  );
  copyFileSync(
    join(root, "pnpm-workspace.yaml"),
    join(directory, "pnpm-workspace.yaml"),
  );
  for (const [folder, name] of Object.entries(packages)) {
    mkdirSync(join(directory, folder), { recursive: true });
    writeFileSync(
      join(directory, folder, "package.json"),
      `{"name":"${name}"}`,
    );
  }
  return directory;
}

test("a check whose pnpm --filter names no workspace package, also inside a root script it runs, is not run and names the package, never passed", {
  timeout: 60_000,
}, async () => {
  const renamedWeb = workspaceFixture({
    "apps/server": "@resolay/server",
    "apps/web": "@resolay/web-app",
    "packages/schema": "@resolay/schema",
    "packages/sdk": "@resolay/sdk",
    "packages/mcp": "@resolay/mcp",
    "packages/cli": "@resolay/cli",
  });
  const selection = plan(modified("package.json"), formalPaths);
  const results = await runChecks(
    selection,
    options("--only", "build"),
    checkRunner(selection, { ...checkContext(), root: renamedWeb }, () => true),
    () => {},
  );
  expect(results.filter(({ id }) => id === "build")).toEqual([
    expect.objectContaining({
      status: "not run: unavailable",
      reason: expect.stringContaining(
        "no package in pnpm-workspace.yaml is named @resolay/web,",
      ),
    }),
  ]);
  expect(missingFilterPackages(renamedWeb, [["pnpm", "build"]])).toEqual([
    "@resolay/web",
  ]);
  expect(missingFilterPackages(renamedWeb, [["pnpm", "e2e"]])).toEqual([
    "@resolay/web",
  ]);
  expect(missingFilterPackages(renamedWeb, checks.lint.local)).toEqual([]);
  expect(
    missingFilterPackages(
      root,
      checkOrder.flatMap((id) => commandsFor(id, selection, () => true)),
    ),
  ).toEqual([]);

  const nested = workspaceFixture({
    "apps/web": "@resolay/web",
    "packages/nested/schema": "@resolay/schema",
  });
  writeFileSync(
    join(nested, "pnpm-workspace.yaml"),
    "packages:\n  - apps/*\n  - packages/**\n  - '!apps/web'\n",
  );
  expect(missingFilterPackages(nested, [["pnpm", "e2e"]])).toEqual([
    "@resolay/web",
  ]);
  expect(missingFilterPackages(nested, checks.openapi.local)).toEqual([]);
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
  const scratch = temporaryDirectory("resolay-preflight-test-");
  return {
    root,
    scratch,
    env: process.env,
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
      expect(drift.outcome).toBe("failed");
      expect(drift.reason).toContain(`Run ${fix}`);
      expect(drift.output).toContain(`Fix: ${fix}`);
      expect(drift.output).toContain("-{}");
      const [generated = ""] = readdirSync(context.scratch);
      copyFileSync(join(context.scratch, generated), matching);
      expect(await checkGeneratedFile(id, context, matching)).toMatchObject({
        outcome: "passed",
      });
    }),
  );
  expect(repositoryFingerprint()).toEqual(before);
});

const server = join(root, "apps/server");
const builtSchema = existsSync(join(root, "packages/schema/dist/index.js"));

function serverFixture(config: Record<string, string>): string {
  const directory = temporaryDirectory("resolay-preflight-server-");
  writeFileSync(
    join(directory, "drizzle.config.ts"),
    `export default ${JSON.stringify({
      dialect: "postgresql",
      schema: [relative(directory, join(server, "src/db/schema.ts"))],
      casing: "snake_case",
      ...config,
    })};\n`,
  );
  return directory;
}

function withRepositoryHistory(fixture: string, out: string): string {
  cpSync(join(server, "drizzle"), join(fixture, out), { recursive: true });
  return fixture;
}

async function generateHistory(fixture: string, casing: string) {
  const config = join(fixture, "generate.mjs");
  writeFileSync(
    config,
    `export default ${JSON.stringify({
      dialect: "postgresql",
      schema: join(server, "src/db/schema.ts"),
      casing,
      out: relative(
        realpathSync(server),
        join(realpathSync(fixture), "history"),
      ),
    })};\n`,
  );
  const generation = spawn(
    "pnpm",
    ["exec", "drizzle-kit", "generate", "--config", config],
    { cwd: server, stdio: "ignore" },
  );
  const [code] = await once(generation, "close");
  expect(code).toBe(0);
}

test.skipIf(!builtSchema)(
  "the migrations check generates as the server's drizzle config says, from the history in its out folder and with its casing",
  { timeout: 60_000 },
  async () => {
    const movedHistory = withRepositoryHistory(
      serverFixture({ out: "./history" }),
      "history",
    );
    const camelCaseOnSnakeHistory = withRepositoryHistory(
      serverFixture({ out: "./history", casing: "camelCase" }),
      "history",
    );
    const camelCaseHistory = serverFixture({
      out: "./history",
      casing: "camelCase",
    });
    const [moved, camelCaseOnSnake] = await Promise.all([
      checkMigrations(checkContext(), movedHistory),
      checkMigrations(checkContext(), camelCaseOnSnakeHistory),
      generateHistory(camelCaseHistory, "camelCase"),
    ]);
    expect(moved.outcome).toBe("passed");
    expect(camelCaseOnSnake.outcome).toBe("failed");
    expect(
      (await checkMigrations(checkContext(), camelCaseHistory)).outcome,
    ).toBe("passed");
  },
);

function fingerprintOf(directory: string): Map<string, string> {
  return new Map(
    readdirSync(directory, { recursive: true, encoding: "utf8" }).map(
      (name) => {
        const path = join(directory, name);
        return [
          name,
          statSync(path).isFile()
            ? createHash("sha256").update(readFileSync(path)).digest("hex")
            : "folder",
        ];
      },
    ),
  );
}

test.skipIf(!builtSchema)(
  "the migrations check reports what drizzle-kit would add, also through symbolic links, and writes nothing outside its temporary directory",
  { timeout: 60_000 },
  async () => {
    const before = repositoryFingerprint();
    const outside = temporaryDirectory("resolay-preflight-outside-");
    mkdirSync(join(outside, "whole"));
    mkdirSync(join(outside, "meta"));
    writeFileSync(
      join(outside, "meta/_journal.json"),
      '{"version":"7","dialect":"postgresql","entries":[]}',
    );
    const outsideBefore = fingerprintOf(outside);
    const linkedFolder = serverFixture({ out: "./linked-folder" });
    symlinkSync(join(outside, "whole"), join(linkedFolder, "linked-folder"));
    const linkedMeta = serverFixture({ out: "./linked-meta" });
    mkdirSync(join(linkedMeta, "linked-meta"));
    symlinkSync(join(outside, "meta"), join(linkedMeta, "linked-meta/meta"));

    const [folderDrift, metaDrift] = await Promise.all([
      checkMigrations(checkContext(), linkedFolder),
      checkMigrations(checkContext(), linkedMeta),
      checkMigrations(checkContext()),
    ]);
    for (const drift of [folderDrift, metaDrift]) {
      expect(drift?.outcome).toBe("failed");
      expect(drift?.output).toMatch(/^ {2}new 0000_\w+\.sql$/m);
      expect(drift?.reason).toContain(
        "Run pnpm --filter @resolay/server db:generate",
      );
    }
    expect(folderDrift?.output).toMatch(/^ {2}new meta\/_journal\.json$/m);
    expect(metaDrift?.output).toMatch(/^ {2}changed meta\/_journal\.json$/m);
    expect(fingerprintOf(outside)).toEqual(outsideBefore);
    expect(repositoryFingerprint()).toEqual(before);
  },
);

test.skipIf(!builtSchema)(
  "the migrations check reads the drizzle config with the server folder as the working directory, as db:generate does, so paths resolved against it are the server's",
  { timeout: 60_000 },
  async () => {
    const fixture = temporaryDirectory("resolay-preflight-server-");
    const schema = relative(fixture, join(server, "src/db/schema.ts"));
    writeFileSync(
      join(fixture, "drizzle.config.ts"),
      `import { resolve } from "node:path";
export default { dialect: "postgresql", schema: resolve(${JSON.stringify(schema)}), casing: "snake_case", out: resolve("drizzle") };
`,
    );
    withRepositoryHistory(fixture, "drizzle");
    expect(await checkMigrations(checkContext(), fixture)).toMatchObject({
      outcome: "passed",
    });
  },
);

test("the migrations check is not run when the drizzle config's out folder does not exist or is outside the repository, and names the folder", {
  timeout: 30_000,
}, async () => {
  const missing = serverFixture({ out: "./missing" });
  const outside = temporaryDirectory("resolay-preflight-outside-");
  const elsewhere = serverFixture({ out: outside });
  expect(await checkMigrations(checkContext(), missing)).toEqual({
    outcome: "unavailable",
    output: "",
    reason: `the drizzle config's out folder ${join(realpathSync(missing), "missing")} is not a directory`,
  });
  expect(await checkMigrations(checkContext(), elsewhere)).toEqual({
    outcome: "unavailable",
    output: "",
    reason: `the drizzle config's out folder ${realpathSync(outside)} is outside the repository, so CI does not check it`,
  });
});

test("the API check is unavailable and says to fetch the tags when the clone has no release tag before HEAD", async () => {
  const directory = repositoryOn("main");
  const context = { ...checkContext(), root: directory, env: isolatedGit };
  const apiCheckOnly = async () =>
    (
      await runChecks(
        plan(modified("scripts/api-check.ts"), formalPaths),
        options("--only", "api-check"),
        () => checkApi(context),
        () => {},
      )
    ).filter(({ id }) => id === "api-check");
  for (const tagAtHead of [false, true]) {
    if (tagAtHead) gitIn(directory, "tag", "v0.1.0");
    const results = await apiCheckOnly();
    expect(results).toEqual([
      expect.objectContaining({
        status: "not run: unavailable",
        reason: expect.stringContaining("git fetch --tags"),
      }),
    ]);
    expect(exitCodeOf(results)).toBe(3);
  }
  expect(whyApiCheckCannotCompare(directory, isolatedGit)).toContain(
    "git fetch --tags",
  );
  write(directory, { "later.ts": "export const later = 1;\n" });
  gitIn(directory, "add", "later.ts");
  gitIn(directory, "commit", "--quiet", "--message", "later");
  expect(whyApiCheckCannotCompare(directory, isolatedGit)).toBeUndefined();
});

test("the API check is unavailable and says to unshallow when the clone is shallow", () => {
  const source = repositoryOn("main");
  write(source, { "later.ts": "export const later = 1;\n" });
  gitIn(source, "add", "later.ts");
  gitIn(source, "commit", "--quiet", "--message", "later");
  const clone = join(temporaryDirectory("resolay-preflight-shallow-"), "clone");
  gitIn(
    source,
    "clone",
    "--quiet",
    "--depth",
    "1",
    pathToFileURL(source).href,
    clone,
  );
  expect(whyApiCheckCannotCompare(clone, isolatedGit)).toContain(
    "git fetch --unshallow --tags",
  );
});

test("a check whose command cannot start, because it is missing or not executable, is reported as not run and unavailable with the reason, not as failed", async () => {
  const context = checkContext();
  const notExecutable = join(context.scratch, "check.sh");
  writeFileSync(notExecutable, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  for (const [command, reason] of [
    [
      "resolay-no-such-command",
      "resolay-no-such-command --version could not start: spawn resolay-no-such-command ENOENT",
    ],
    [
      notExecutable,
      `${notExecutable} --version could not start: spawn ${notExecutable} EACCES`,
    ],
  ] as const) {
    const results = await runChecks(
      plan(modified("README.md"), formalPaths),
      options("--only", "lint"),
      () => runCommands([[command, "--version"]], context),
      () => {},
    );
    const lint = results.filter(({ id }) => id === "lint");
    expect(lint).toEqual([
      expect.objectContaining({ status: "not run: unavailable", reason }),
    ]);
    expect(exitCodeOf(lint)).toBe(3);
  }
  expect(
    await runCommands(
      [
        ["resolay-no-such-command"],
        [process.execPath, "--eval", "process.exit(1)"],
      ],
      context,
    ),
  ).toMatchObject({ outcome: "failed" });
});

test("a check whose command spawn refuses at once, as when PATH names a file, is reported as not run and unavailable, not as failed", {
  timeout: 30_000,
}, async () => {
  const context = checkContext();
  const file = join(context.scratch, "not-a-folder");
  writeFileSync(file, "");
  const results = await runChecks(
    plan(modified("README.md"), formalPaths),
    options("--only", "lint"),
    () =>
      runCommands([["resolay-no-such-command"]], context, {
        ...process.env,
        PATH: file,
      }),
    () => {},
  );
  expect(results.filter(({ id }) => id === "lint")).toEqual([
    expect.objectContaining({
      status: "not run: unavailable",
      reason: "resolay-no-such-command could not start: spawn ENOTDIR",
    }),
  ]);
});

test("stopping a check sends it the signal and kills its process group only when it outlasts the grace period", {
  timeout: 30_000,
}, async () => {
  const started = async (code: string) => {
    const child = spawn(
      process.execPath,
      ["--eval", `${code}; console.log("ready"); setInterval(() => {}, 1000);`],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });
    await once(child.stdout, "data");
    return child;
  };
  const stubborn = await started(
    `process.on("SIGINT", () => {}); process.on("SIGTERM", () => {})`,
  );
  const obedient = await started("");
  const closed = Promise.all([
    once(stubborn, "close"),
    once(obedient, "close"),
  ]);
  const before = performance.now();
  await stopChildren(new Set([stubborn, obedient]), "SIGINT", 300);
  const [[, stubbornSignal], [, obedientSignal]] = await closed;
  expect(performance.now() - before).toBeLessThan(3000);
  expect(stubbornSignal).toBe("SIGKILL");
  expect(obedientSignal).toBe("SIGINT");
});

function probe(pid: number): string {
  try {
    process.kill(pid, 0);
    return "running";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "unknown";
  }
}

function isZombie(stat: string): boolean {
  return (
    stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(" ")[0] === "Z"
  );
}

function gone(pid: number): boolean {
  try {
    return isZombie(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return probe(pid) === "ESRCH";
  }
}

test("a process counts as gone once it has exited, also as a zombie that no parent reaps, read from the state after the last parenthesis of /proc/<pid>/stat", {
  timeout: 30_000,
}, () => {
  expect(isZombie("4242 (node) Z 1 4242 4242 0 -1 4194828")).toBe(true);
  expect(isZombie("4242 (node) S 1 4242 4242 0 -1 4194828")).toBe(false);
  expect(isZombie("4242 (a) Z (b) S 1 4242 4242 0 -1")).toBe(false);
  expect(isZombie("4242 (a) S (b) Z 1 4242 4242 0 -1")).toBe(true);
  expect(gone(process.pid)).toBe(false);
  expect(gone(spawnSync(process.execPath, ["--eval", ""]).pid)).toBe(true);
});

test("stopping a check kills the processes it started too, even when the check itself exits on the signal and they ignore it", {
  timeout: 30_000,
}, async () => {
  const grandchildCode = `process.on("SIGINT", () => {}); console.log("ready"); setInterval(() => {}, 1000);`;
  const check = spawn(
    process.execPath,
    [
      "--eval",
      `const { spawn } = process.getBuiltinModule("node:child_process");
const grandchild = spawn(process.execPath, ["--eval", ${JSON.stringify(grandchildCode)}], { stdio: ["ignore", "pipe", "ignore"] });
grandchild.stdout.once("data", () => console.log(grandchild.pid));
setInterval(() => {}, 1000);`,
    ],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  const [line] = await once(check.stdout.setEncoding("utf8"), "data");
  const grandchild = Number(line);
  onTestFinished(() => {
    if (probe(grandchild) === "running") process.kill(grandchild, "SIGKILL");
  });
  expect(probe(grandchild)).toBe("running");
  const closed = once(check, "close");
  await stopChildren(new Set([check]), "SIGINT", 300);
  const [, signal] = await closed;
  expect(signal).toBe("SIGINT");
  expect(gone(grandchild)).toBe(true);
});

test("a second interrupt kills the process group that the first is still waiting on, and the stop ends only once the group is gone", {
  timeout: 60_000,
}, async () => {
  let reported = (_pid: number) => {};
  const grandchildReported = new Promise<number>((done) => {
    reported = done;
  });
  const context: Context = {
    ...checkContext(),
    verbose: true,
    echo: (text) => {
      const [pid] = text.match(/^\d+$/m) ?? [];
      if (pid !== undefined) reported(Number(pid));
    },
  };
  const grandchildCode = `process.on("SIGINT", () => {}); console.log("ready"); setInterval(() => {}, 1000);`;
  const check = runCommands(
    [
      [
        process.execPath,
        "--eval",
        `const { spawn } = process.getBuiltinModule("node:child_process");
const grandchild = spawn(process.execPath, ["--eval", ${JSON.stringify(grandchildCode)}], { stdio: ["ignore", "pipe", "ignore"] });
grandchild.stdout.once("data", () => console.log(grandchild.pid));
setInterval(() => {}, 1000);`,
      ],
    ],
    context,
  );
  const grandchild = await grandchildReported;
  onTestFinished(() => {
    if (!gone(grandchild)) process.kill(grandchild, "SIGKILL");
  });
  const first = stopRun(context, "SIGINT", 10_000);
  await check;
  expect(gone(grandchild)).toBe(false);
  await stopRun(context, "SIGINT", 2_000);
  expect(gone(grandchild)).toBe(true);
  expect(existsSync(context.scratch)).toBe(false);
  await first;
});

type StubCall = {
  command: "docker" | "pnpm" | "e2e-compose";
  argv: string[];
  cwd: string;
  composeEnvironment: Record<string, string>;
};

const composeWorks = "";
const composeFails = "exit 1";
const everyTestPasses = "";
const outputDirectoryLine =
  "e2e compose: project resolay-e2e-0123456789ab, output in /somewhere/e2e-compose-output/resolay-e2e-0123456789ab";

function onHostPath(command: string): string {
  const found = (process.env.PATH ?? "")
    .split(":")
    .map((directory) => join(directory, command))
    .find((file) => existsSync(file));
  if (found === undefined) throw new Error(`${command} is not on PATH`);
  return found;
}

const unitSeparator = "\x1f";
const notExecutable = 0o644;

function composeFixture({
  docker = composeWorks,
  script = everyTestPasses,
  environment = {},
}: {
  docker?: string | "not installed";
  script?: string | "not in the repository";
  environment?: Record<string, string>;
} = {}) {
  const repository = workspaceFixture({ "apps/web": "@resolay/web" });
  const bin = temporaryDirectory("resolay-preflight-bin-");
  const record = join(bin, "calls.tsv");
  const bash = onHostPath("bash");
  symlinkSync(bash, join(bin, "bash"));
  symlinkSync(onHostPath("sleep"), join(bin, "sleep"));
  const stub = (
    file: string,
    command: StubCall["command"],
    body: string,
    mode: number,
  ) => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(
      file,
      [
        `#!${bash}`,
        "unit=$'\\x1f'",
        "arguments=",
        'for argument in "$@"; do arguments+="$argument$unit"; done',
        "environment=",
        'for name in $(compgen -v RESOLAY_E2E_); do eval "value=\\$$name"; environment+="$name=$value$unit"; done',
        `printf '%s\\t%s\\t%s\\t%s\\n' ${command} "$PWD" "$arguments" "$environment" >> '${record}'`,
        body,
        "",
      ].join("\n"),
      { mode },
    );
  };
  stub(join(bin, "pnpm"), "pnpm", "", 0o755);
  if (docker !== "not installed") {
    stub(join(bin, "docker"), "docker", docker, 0o755);
  }
  const scriptFile = join(repository, "scripts/e2e-compose.sh");
  if (script !== "not in the repository") {
    stub(scriptFile, "e2e-compose", script, notExecutable);
  }
  const context: Context = {
    ...checkContext(),
    root: repository,
    env: { PATH: bin, ...environment },
  };
  const units = (joined: string) => joined.split(unitSeparator).slice(0, -1);
  const calls = (): StubCall[] =>
    existsSync(record)
      ? readFileSync(record, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => {
            const [command, cwd = "", argv = "", environment = ""] =
              line.split("\t");
            return {
              command: command as StubCall["command"],
              argv: units(argv),
              cwd,
              composeEnvironment: Object.fromEntries(
                units(environment).map((pair) => {
                  const equals = pair.indexOf("=");
                  return [pair.slice(0, equals), pair.slice(equals + 1)];
                }),
              ),
            };
          })
      : [];
  return { repository: realpathSync(repository), scriptFile, context, calls };
}

const checksThatStartABrowser: CheckId[] = ["e2e", "captures", "e2e-browsers"];
const onlyE2eIsHeavy = plan(
  modified("scripts/authentik-checklist.ts"),
  formalPaths,
);

async function heavyRun(
  { context, calls }: ReturnType<typeof composeFixture>,
  selection = onlyE2eIsHeavy,
) {
  const browserCheck = checkRunner(selection, context, () => true);
  const results = await runChecks(
    selection,
    options("--heavy"),
    async (id) =>
      checksThatStartABrowser.includes(id)
        ? browserCheck(id)
        : { outcome: "passed", output: "" },
    () => {},
  );
  return {
    results,
    e2e: results.find(({ id }) => id === "e2e"),
    exitCode: exitCodeOf(results),
    scriptCalls: calls().filter(({ command }) => command === "e2e-compose"),
    hostPnpmCalls: calls().filter(({ command }) => command === "pnpm"),
  };
}

test("--heavy runs the whole e2e suite once through scripts/e2e-compose.sh from the repository root, also when the script has no executable bit, with no Playwright argument and no pnpm call on the host, and exit 0 passes", async () => {
  const fixture = composeFixture();
  expect(statSync(fixture.scriptFile).mode & 0o111).toBe(0);
  expect([...onlyE2eIsHeavy.checks.keys()]).toEqual([
    "lint",
    "typecheck",
    "tests",
    "e2e",
  ]);
  const run = await heavyRun(fixture);
  expect(fixture.calls()).toEqual([
    {
      command: "docker",
      argv: ["compose", "version"],
      cwd: fixture.repository,
      composeEnvironment: {},
    },
    {
      command: "e2e-compose",
      argv: [],
      cwd: fixture.repository,
      composeEnvironment: {},
    },
  ]);
  expect(run.e2e?.status).toBe("passed");
  expect(run.exitCode).toBe(0);
});

test("a narrowed e2e run gives scripts/e2e-compose.sh the spec filter as its only Playwright argument", async () => {
  const fixture = composeFixture();
  const run = await heavyRun(
    fixture,
    plan(modified("apps/web/e2e/inbox.spec.ts"), formalPaths),
  );
  expect(run.scriptCalls.map(({ argv }) => argv)).toEqual([
    [String.raw`(^|/)e2e/inbox\.spec\.ts$`],
  ]);
  expect(run.e2e?.status).toBe("passed");
  expect(run.hostPnpmCalls).toEqual([]);
});

test("a failed test in the Compose run fails the e2e check with exit code 1, names the script's output directory, and is not run again", async () => {
  const fixture = composeFixture({
    script: `echo '${outputDirectoryLine}'\necho '1 failed'\nexit 1`,
  });
  const run = await heavyRun(fixture);
  expect(run.e2e).toMatchObject({
    status: "failed",
    reason: `bash scripts/e2e-compose.sh exited with code 1; ${outputDirectoryLine}`,
  });
  expect(run.exitCode).toBe(1);
  expect(run.scriptCalls).toHaveLength(1);
  expect(run.hostPnpmCalls).toEqual([]);
});

test("exit code 2 of scripts/e2e-compose.sh is reported as not run, never as passed or failed, and nothing runs on the host instead", async () => {
  const fixture = composeFixture({ script: "exit 2" });
  const run = await heavyRun(fixture);
  expect(run.e2e).toMatchObject({
    status: "not run: unavailable",
    reason:
      "docker compose is not available: bash scripts/e2e-compose.sh exited with code 2",
  });
  expect(run.exitCode).toBe(3);
  expect(run.scriptCalls).toHaveLength(1);
  expect(run.hostPnpmCalls).toEqual([]);
});

test.each([
  ["docker is not installed", "not installed"],
  ["docker compose version fails", composeFails],
])(
  "when %s, the e2e check is not run, and neither the script nor anything on the host runs",
  async (_, docker) => {
    const fixture = composeFixture({ docker });
    const run = await heavyRun(fixture);
    expect(run.e2e).toMatchObject({
      status: "not run: unavailable",
      reason: "docker compose is not available",
    });
    expect(run.exitCode).toBe(3);
    expect(run.scriptCalls).toEqual([]);
    expect(run.hostPnpmCalls).toEqual([]);
  },
);

test("without scripts/e2e-compose.sh in the repository, the e2e check is not run and names the missing script, and nothing runs on the host", async () => {
  const fixture = composeFixture({ script: "not in the repository" });
  const run = await heavyRun(fixture);
  expect(run.e2e).toMatchObject({
    status: "not run: unavailable",
    reason: "scripts/e2e-compose.sh is missing",
  });
  expect(run.exitCode).toBe(3);
  expect(fixture.calls()).toEqual([]);
});

test("captures and the Firefox and WebKit runs never run on the host, even with --heavy, so a run that selects them exits 3", async () => {
  const fixture = composeFixture();
  const run = await heavyRun(
    fixture,
    plan(modified("apps/server/test/receiver.ts"), formalPaths),
  );
  expect(
    run.results
      .filter(({ id }) => checksThatStartABrowser.includes(id))
      .map(({ id, status, reason }) => ({ id, status, reason })),
  ).toEqual([
    { id: "e2e", status: "passed" },
    { id: "captures", status: "not run: CI only", reason: "CI runs it" },
    { id: "e2e-browsers", status: "not run: CI only", reason: "CI runs it" },
  ]);
  expect(run.exitCode).toBe(3);
  expect(fixture.calls().map(({ command }) => command)).toEqual([
    "docker",
    "e2e-compose",
  ]);
});

test("the RESOLAY_E2E_ variables of preflight's environment reach scripts/e2e-compose.sh unchanged, and preflight adds none", async () => {
  const environment = {
    RESOLAY_E2E_OUTPUT_DIR: "/somewhere/else",
    RESOLAY_E2E_RUNNER_CPUS: "3",
  };
  const run = await heavyRun(composeFixture({ environment }));
  expect(
    run.scriptCalls.map(({ composeEnvironment }) => composeEnvironment),
  ).toEqual([environment]);
});

test("a change set that preflight cannot read still selects e2e under --heavy and runs it once through Compose, never on the host", async () => {
  const fixture = composeFixture();
  const run = await heavyRun(
    fixture,
    planForUnknownChange("no commit to compare with"),
  );
  expect(run.e2e?.status).toBe("passed");
  expect(run.scriptCalls.map(({ argv }) => argv)).toEqual([[]]);
  expect(run.hostPnpmCalls).toEqual([]);
});

const graceOfOtherChecksMs = 100;
const runsUntilStopped = "echo started\nwhile :; do sleep 0.05; done";

async function stoppedComposeRun(
  script: string,
  signals: NodeJS.Signals[],
  cleanUpGraceMs: number,
) {
  const marks = temporaryDirectory("resolay-preflight-marks-");
  const printed: string[] = [];
  let reported = () => {};
  const started = new Promise<void>((done) => {
    reported = done;
  });
  const fixture = composeFixture({ script, environment: { MARKS: marks } });
  const context: Context = {
    ...fixture.context,
    verbose: true,
    echo: (text) => {
      printed.push(text);
      if (text.includes("started")) reported();
    },
  };
  const run = checkE2eInCompose(
    context,
    ["bash", "scripts/e2e-compose.sh"],
    cleanUpGraceMs,
  );
  await started;
  await Promise.all(
    signals.map((signal) => stopRun(context, signal, graceOfOtherChecksMs)),
  );
  return {
    run: await run,
    printed: printed.join(""),
    marked: (name: string) => existsSync(join(marks, name)),
  };
}

test("a second and a third signal while the Compose run cleans up do not kill it, so it finishes removing its containers, and preflight says once that it waits", {
  timeout: 30_000,
}, async () => {
  const stopped = await stoppedComposeRun(
    `trap 'sleep 0.7; : > "$MARKS/removed"; exit 143' TERM\n${runsUntilStopped}`,
    ["SIGINT", "SIGINT", "SIGTERM"],
    10_000,
  );
  expect(stopped.run).toMatchObject({
    outcome: "failed",
    reason: expect.stringContaining("exited with code 143"),
  });
  expect(stopped.marked("removed")).toBe(true);
  expect(
    stopped.printed.split(
      "The Compose run is cleaning up. Preflight waits up to 10.0s for it, also when it is interrupted again.\n",
    ),
  ).toHaveLength(2);
  expect(stopped.printed).not.toContain("was killed");
});

test("a Compose run that outlasts its cleanup grace is killed, and preflight names its project and the two commands that remove what it left", {
  timeout: 30_000,
}, async () => {
  const stopped = await stoppedComposeRun(
    `trap '' TERM\necho '${outputDirectoryLine}'\n${runsUntilStopped}`,
    ["SIGINT"],
    300,
  );
  expect(stopped.run).toMatchObject({
    outcome: "failed",
    reason: expect.stringContaining("was stopped by SIGKILL"),
  });
  expect(stopped.printed).toContain(
    [
      "The Compose run was killed before it finished cleaning up. Remove what project resolay-e2e-0123456789ab left:",
      "  docker compose --project-name resolay-e2e-0123456789ab --file docker/compose.e2e.yaml down --volumes --remove-orphans",
      "  docker image rm resolay-e2e-runner:0123456789ab",
      "",
    ].join("\n"),
  );
});

test("SIGHUP reaches the Compose run as SIGTERM", {
  timeout: 30_000,
}, async () => {
  const stopped = await stoppedComposeRun(
    `trap ': > "$MARKS/term"; exit 143' TERM\ntrap ': > "$MARKS/hup"; exit 129' HUP\n${runsUntilStopped}`,
    ["SIGHUP"],
    10_000,
  );
  expect(stopped.marked("term")).toBe(true);
  expect(stopped.marked("hup")).toBe(false);
});

test("only the Compose script receives the stop signal, so a process it started keeps running until the script's own trap stops it", {
  timeout: 30_000,
}, async () => {
  const stopped = await stoppedComposeRun(
    [
      `( trap ': > "$MARKS/step-signalled"' TERM INT HUP; while :; do sleep 0.05; done ) &`,
      "step=$!",
      `trap 'sleep 0.4; kill -KILL "$step"; : > "$MARKS/removed"; exit 143' TERM`,
      "echo started",
      "wait",
    ].join("\n"),
    ["SIGTERM", "SIGINT"],
    10_000,
  );
  expect(stopped.marked("removed")).toBe(true);
  expect(stopped.marked("step-signalled")).toBe(false);
});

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
