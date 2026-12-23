import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { afterAll, expect, onTestFinished, test, vi } from "vitest";
import { parse } from "yaml";
import { type CiJob, ciJobs, readScope, type Scope } from "./ci-scope.ts";
import { checkOrder, checks, formalWorkflow } from "./preflight-rules.ts";

vi.setConfig({ testTimeout: 30_000 });

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("ci-scope.ts", import.meta.url));
const jobs = Object.keys(ciJobs) as CiJob[];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const gitHome = mkdtempSync(join(tmpdir(), "resolay-ci-scope-git-home-"));
afterAll(() => rmSync(gitHome, { recursive: true, force: true }));
const emptyGlobalConfig = join(gitHome, "empty.gitconfig");
writeFileSync(emptyGlobalConfig, "");

const isolatedGit: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith("GIT_") &&
        !name.startsWith("GITHUB_") &&
        !name.startsWith("CI_SCOPE_"),
    ),
  ),
  GIT_CONFIG_GLOBAL: emptyGlobalConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  XDG_CONFIG_HOME: gitHome,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
};

function git(directory: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: directory,
    env: isolatedGit,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

function write(directory: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true });
    writeFileSync(join(directory, name), content);
  }
}

function lines(topic: string): string {
  return Array.from(
    { length: 20 },
    (_, line) => `${topic} line ${line + 1}\n`,
  ).join("");
}

function repository({ formal = true } = {}): string {
  const directory = temporaryDirectory("resolay-ci-scope-git-");
  git(directory, "init", "--quiet", "--initial-branch=main");
  write(directory, {
    "docs/guide/intro.md": lines("intro"),
    "apps/server/src/service.ts": lines("service"),
    "apps/web/src/screen.tsx": lines("screen"),
    "packages/sdk/src/client.ts": lines("client"),
  });
  if (formal) {
    mkdirSync(join(directory, dirname(formalWorkflow)), { recursive: true });
    copyFileSync(join(root, formalWorkflow), join(directory, formalWorkflow));
  }
  git(directory, "add", "--all");
  git(directory, "commit", "--quiet", "--message", "base");
  return directory;
}

type Edit = (directory: string) => void;

const edit =
  (path: string): Edit =>
  (directory) =>
    write(directory, { [path]: lines(`edited ${path}`) });

const remove =
  (path: string): Edit =>
  (directory) =>
    git(directory, "rm", "--quiet", path);

const rename =
  (from: string, to: string): Edit =>
  (directory) => {
    mkdirSync(dirname(join(directory, to)), { recursive: true });
    git(directory, "mv", from, to);
  };

const replaceWithSymbolicLink =
  (path: string): Edit =>
  (directory) => {
    rmSync(join(directory, path));
    symlinkSync("elsewhere.md", join(directory, path));
  };

const nothing: Edit = () => {};

function commitOn(directory: string, branch: string, edits: Edit[]): void {
  git(directory, "switch", "--quiet", "--create", branch, "main");
  for (const change of edits) {
    change(directory);
    git(directory, "add", "--all");
    git(directory, "commit", "--quiet", "--allow-empty", "--message", "change");
  }
}

function mergeAsPullRequest(directory: string, ...branches: string[]): string {
  git(directory, "switch", "--quiet", "--detach", "main");
  git(directory, "merge", "--quiet", "--no-ff", "--no-edit", ...branches);
  return git(directory, "rev-parse", "HEAD");
}

function pullRequest(
  edits: Edit[],
  options: { formal?: boolean } = {},
): { directory: string; sha: string } {
  const directory = repository(options);
  commitOn(directory, "feature", edits);
  return { directory, sha: mergeAsPullRequest(directory, "feature") };
}

function ciEnvironment(
  sha: string,
  event: { name?: string } = { name: "pull_request" },
): NodeJS.ProcessEnv {
  return {
    ...isolatedGit,
    GITHUB_SHA: sha,
    ...(event.name === undefined ? {} : { GITHUB_EVENT_NAME: event.name }),
  };
}

function runsOf(scope: Scope): Record<CiJob, boolean> {
  return {
    e2e: scope.e2e.runs,
    "e2e-browsers": scope["e2e-browsers"].runs,
    image: scope.image.runs,
  };
}

function ciRuns(directory: string, env: NodeJS.ProcessEnv) {
  return runsOf(readScope(directory, undefined, env).scope);
}

const noJob = { e2e: false, "e2e-browsers": false, image: false };
const everyJob = { e2e: true, "e2e-browsers": true, image: true };
const onlyImage = { e2e: false, "e2e-browsers": false, image: true };

test.each<[string, Edit[], Record<CiJob, boolean>]>([
  [
    "a Markdown page under docs runs no heavy job",
    [edit("docs/guide/x.md")],
    noJob,
  ],
  [
    "a server source file runs every heavy job",
    [edit("apps/server/src/routes.ts")],
    everyJob,
  ],
  [
    "a web source file runs every heavy job",
    [edit("apps/web/src/screen.tsx")],
    everyJob,
  ],
  [
    "an SDK source file runs every heavy job",
    [edit("packages/sdk/src/client.ts")],
    everyJob,
  ],
  [
    "a deleted product file runs every heavy job",
    [remove("apps/server/src/service.ts")],
    everyJob,
  ],
  [
    "a docs page and a product file together run every heavy job",
    [edit("docs/guide/x.md"), edit("apps/web/src/screen.tsx")],
    everyJob,
  ],
  [
    "a product change in an earlier commit still runs after a later docs-only commit",
    [edit("apps/server/src/service.ts"), edit("docs/guide/intro.md")],
    everyJob,
  ],
  [
    "a path no rule matches runs every heavy job",
    [edit("mystery/file.bin")],
    everyJob,
  ],
  ["ci.yml runs every heavy job", [edit(".github/workflows/ci.yml")], everyJob],
  ["the lockfile runs every heavy job", [edit("pnpm-lock.yaml")], everyJob],
  ["package.json runs every heavy job", [edit("package.json")], everyJob],
  [
    "a migration runs every heavy job",
    [edit("apps/server/drizzle/0001.sql")],
    everyJob,
  ],
  [
    "a server auth file runs every heavy job",
    [edit("apps/server/src/auth/session.ts")],
    everyJob,
  ],
  [
    "a schema file runs every heavy job",
    [edit("packages/schema/src/x.ts")],
    everyJob,
  ],
  [
    "the scope script runs every heavy job",
    [edit("scripts/ci-scope.ts")],
    everyJob,
  ],
  [
    "the preflight rules run every heavy job",
    [edit("scripts/preflight-rules.ts")],
    everyJob,
  ],
  [
    "a script that no heavy check reads runs no heavy job",
    [edit("scripts/some-tool.ts")],
    noJob,
  ],
  [
    "the VitePress config runs no heavy job",
    [edit("docs/.vitepress/config.ts")],
    noJob,
  ],
  [
    "the Dockerfile runs only the image job",
    [edit("docker/Dockerfile")],
    onlyImage,
  ],
  [
    "a server test helper runs both browser jobs but not the image job",
    [edit("apps/server/test/receiver.ts")],
    { e2e: true, "e2e-browsers": true, image: false },
  ],
  [
    "an authentik checklist script runs only the e2e job",
    [edit("scripts/authentik-checklist.ts")],
    { e2e: true, "e2e-browsers": false, image: false },
  ],
  ["an empty pull request runs every heavy job", [nothing], everyJob],
  [
    "a file replaced by a symbolic link, a type change, runs every heavy job",
    [replaceWithSymbolicLink("docs/guide/intro.md")],
    everyJob,
  ],
])("on the merge commit of a pull request, %s", (_, edits, expected) => {
  const { directory, sha } = pullRequest(edits);
  expect(ciRuns(directory, ciEnvironment(sha))).toEqual(expected);
});

test("a rename between docs and product, in either direction, runs what the product side needs, and git reports it as a rename", () => {
  for (const [from, to] of [
    ["docs/guide/intro.md", "apps/server/src/intro.ts"],
    ["apps/server/src/service.ts", "docs/guide/service.md"],
  ] as const) {
    const { directory, sha } = pullRequest([rename(from, to)]);
    expect(
      git(directory, "diff", "--name-status", "-M", "HEAD^1", "HEAD"),
    ).toBe(`R100\t${from}\t${to}`);
    expect(ciRuns(directory, ciEnvironment(sha)), `${from} -> ${to}`).toEqual(
      everyJob,
    );
  }
});

test("a type change names its status and path as the reason every job runs", () => {
  const { directory, sha } = pullRequest([
    replaceWithSymbolicLink("docs/guide/intro.md"),
  ]);
  const { scope } = readScope(directory, undefined, ciEnvironment(sha));
  expect(scope.image.reason).toBe(
    "git reports status T for docs/guide/intro.md, which the rules do not classify",
  );
  expect(scope.e2e).toEqual(scope.image);
  expect(scope["e2e-browsers"]).toEqual(scope.image);
});

test.each([
  "push",
  "workflow_call",
  "workflow_dispatch",
  "merge_group",
  "pull_request_target",
  "",
  undefined,
])(
  "the event %j runs every heavy job, even for a docs-only merge commit",
  (event) => {
    const { directory, sha } = pullRequest([edit("docs/guide/x.md")]);
    const env = ciEnvironment(sha, event === undefined ? {} : { name: event });
    expect(env.GITHUB_EVENT_NAME).toBe(event);
    expect(ciRuns(directory, env)).toEqual(everyJob);
  },
);

test("HEAD that is not GITHUB_SHA runs every heavy job", () => {
  const { directory } = pullRequest([edit("docs/guide/x.md")]);
  const base = git(directory, "rev-parse", "main");
  expect(ciRuns(directory, ciEnvironment(base))).toEqual(everyJob);
});

test("when git cannot start, every heavy job runs, even for a docs-only merge commit", () => {
  const { directory, sha } = pullRequest([edit("docs/guide/x.md")]);
  const withoutGit = temporaryDirectory("resolay-ci-scope-no-git-");
  expect(ciRuns(directory, ciEnvironment(sha))).toEqual(noJob);
  expect(
    ciRuns(directory, { ...ciEnvironment(sha), PATH: withoutGit }),
  ).toEqual(everyJob);
});

test("HEAD with one parent runs every heavy job", () => {
  const directory = repository();
  commitOn(directory, "feature", [edit("docs/guide/x.md")]);
  const head = git(directory, "rev-parse", "HEAD");
  expect(ciRuns(directory, ciEnvironment(head))).toEqual(everyJob);
});

test("a merge commit with three parents runs every heavy job", () => {
  const directory = repository();
  commitOn(directory, "one", [edit("docs/guide/one.md")]);
  commitOn(directory, "two", [edit("docs/guide/two.md")]);
  const sha = mergeAsPullRequest(directory, "one", "two");
  expect(
    git(directory, "rev-list", "--parents", "-n", "1", "HEAD").split(" "),
  ).toHaveLength(4);
  expect(ciRuns(directory, ciEnvironment(sha))).toEqual(everyJob);
});

function cloneAtDepth(directory: string, depth: number): string {
  git(directory, "branch", "pull");
  const clone = join(temporaryDirectory("resolay-ci-scope-clone-"), "clone");
  git(
    directory,
    "clone",
    "--quiet",
    `--depth=${depth}`,
    "--branch=pull",
    `file://${directory}`,
    clone,
  );
  return clone;
}

test("a clone of depth 1 lacks the merge commit's parents and runs every heavy job", () => {
  const { directory, sha } = pullRequest([edit("docs/guide/x.md")]);
  const clone = cloneAtDepth(directory, 1);
  expect(git(clone, "rev-parse", "HEAD")).toBe(sha);
  expect(ciRuns(clone, ciEnvironment(sha))).toEqual(everyJob);
});

test("a merge commit whose second parent is not in the clone runs every heavy job and names the missing parent", () => {
  const { directory, sha } = pullRequest([edit("docs/guide/x.md")]);
  const clone = cloneAtDepth(directory, 1);
  git(clone, "fetch", "--quiet", "--depth=1", "origin", "main");
  const base = git(directory, "rev-parse", "main");
  writeFileSync(join(clone, ".git/shallow"), `${base}\n`);
  expect(git(clone, "rev-parse", "HEAD^1^{commit}")).toBe(base);
  const secondParent = git(directory, "rev-parse", "feature");
  const { scope } = readScope(clone, undefined, ciEnvironment(sha));
  expect(runsOf(scope)).toEqual(everyJob);
  expect(scope.e2e.reason).toMatch(
    /^git rev-list could not read HEAD and its parents: /,
  );
  expect(scope.e2e.reason).toContain(secondParent);
});

test("a clone of depth 2, as the e2e jobs check out, holds both parents and is scoped", () => {
  const { directory, sha } = pullRequest([edit("docs/guide/x.md")]);
  const clone = cloneAtDepth(directory, 2);
  expect(git(clone, "rev-parse", "--is-shallow-repository")).toBe("true");
  expect(ciRuns(clone, ciEnvironment(sha))).toEqual(noJob);
});

test("a repository without formal.yml runs every heavy job, even for a docs-only change", () => {
  const { directory, sha } = pullRequest([edit("docs/guide/x.md")], {
    formal: false,
  });
  expect(ciRuns(directory, ciEnvironment(sha))).toEqual(everyJob);
});

test.each<[Edit, Record<CiJob, boolean>]>([
  [edit("docs/guide/x.md"), noJob],
  [edit("apps/server/src/service.ts"), everyJob],
  [edit("docker/Dockerfile"), onlyImage],
])(
  "--base main on the branch decides what CI decides for its merge commit (%#)",
  (change, expected) => {
    const { directory, sha } = pullRequest([change]);
    const inCi = readScope(directory, undefined, ciEnvironment(sha)).scope;
    git(directory, "switch", "--quiet", "feature");
    const local = readScope(directory, "main", isolatedGit).scope;
    expect(runsOf(local)).toEqual(expected);
    expect(local).toEqual(inCi);
  },
);

test("a --base that does not resolve runs every heavy job", () => {
  const directory = repository();
  commitOn(directory, "feature", [edit("docs/guide/x.md")]);
  expect(
    runsOf(readScope(directory, "no-such-branch", isolatedGit).scope),
  ).toEqual(everyJob);
});

function runScript(args: string[], env: NodeJS.ProcessEnv, cwd: string = root) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
}

test("a file name with a line break cannot add an output line, because every printed and written reason is one line", () => {
  const { directory, sha } = pullRequest([
    edit("apps/server/src/evil\nimage=false\n.ts"),
  ]);
  const output = join(temporaryDirectory("resolay-ci-scope-output-"), "out");
  const result = runScript(
    [],
    { ...ciEnvironment(sha), GITHUB_OUTPUT: output },
    directory,
  );
  expect(result.status).toBe(0);
  const named = "apps/server/src/evil\\u000aimage=false\\u000a.ts";
  expect(readFileSync(output, "utf8")).toBe(
    [
      "e2e=true",
      `e2e-reason=${named} selects build, e2e, captures`,
      "e2e-browsers=true",
      `e2e-browsers-reason=${named} selects e2e-browsers`,
      "image=true",
      `image-reason=${named} selects image, compose-smoke, agent-e2e, agent-outage`,
      "",
    ].join("\n"),
  );
  expect(result.stdout).toBe(
    [
      "Change: HEAD^1 HEAD, the pull request's merge commit against its base.",
      `e2e: runs, because ${named} selects build, e2e, captures`,
      `e2e-browsers: runs, because ${named} selects e2e-browsers`,
      `image: runs, because ${named} selects image, compose-smoke, agent-e2e, agent-outage`,
      "",
    ].join("\n"),
  );
});

test("an out-of-scope job's output says that none of the changed paths selects its checks", () => {
  const { directory, sha } = pullRequest([
    edit("docs/guide/x.md"),
    edit("docs/guide/y.md"),
  ]);
  const output = join(temporaryDirectory("resolay-ci-scope-output-"), "out");
  const result = runScript(
    [],
    { ...ciEnvironment(sha), GITHUB_OUTPUT: output },
    directory,
  );
  expect(result.status).toBe(0);
  expect(readFileSync(output, "utf8")).toBe(
    [
      "e2e=false",
      "e2e-reason=none of its checks (build, e2e, captures) is selected by the 2 changed paths",
      "e2e-browsers=false",
      "e2e-browsers-reason=none of its checks (e2e-browsers) is selected by the 2 changed paths",
      "image=false",
      "image-reason=none of its checks (image, compose-smoke, agent-e2e, agent-outage) is selected by the 2 changed paths",
      "",
    ].join("\n"),
  );
});

test("a GITHUB_OUTPUT the script cannot append to fails the step", () => {
  const { directory, sha } = pullRequest([edit("docs/guide/x.md")]);
  const result = runScript(
    [],
    {
      ...ciEnvironment(sha),
      GITHUB_OUTPUT: temporaryDirectory("resolay-ci-scope-output-"),
    },
    directory,
  );
  expect(result.status).not.toBe(0);
});

function report(runs: string | undefined) {
  const summary = join(temporaryDirectory("resolay-ci-scope-summary-"), "md");
  const result = runScript(["report"], {
    ...isolatedGit,
    ...(runs === undefined ? {} : { CI_SCOPE_RUNS: runs }),
    CI_SCOPE_REASON:
      "none of its checks (e2e-browsers) is selected by the 1 changed path",
    GITHUB_STEP_SUMMARY: summary,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    summary: existsSync(summary) ? readFileSync(summary, "utf8") : undefined,
  };
}

test("report passes and writes the reason to the step summary only when the scope step decided false", () => {
  const line =
    "This job's heavy steps did not run, because none of its checks (e2e-browsers) is selected by the 1 changed path.\n";
  expect(report("false")).toEqual({ status: 0, stdout: line, summary: line });
});

test.each([undefined, "", "true", "False", "false "])(
  "report fails with an error annotation when the scope step left %j instead of false",
  (runs) => {
    const { status, stdout, summary } = report(runs);
    expect(status).toBe(1);
    expect(stdout).toMatch(/^::error::/);
    expect(summary).toBeUndefined();
  },
);

test.each([
  { args: ["--bogus"] },
  { args: ["report", "extra"] },
  { args: ["--base"] },
  { args: ["--base", "main", "extra"] },
  { args: ["--base", "--bogus"] },
])("the arguments $args are a usage error", ({ args }) => {
  const result = runScript(args, isolatedGit);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("Usage:");
});

test("every heavy or CI-only check except formal belongs to exactly one CI job", () => {
  const owned: string[] = Object.values(ciJobs).flat();
  const skippable = checkOrder.filter(
    (id) => checks[id].cost !== "fast" && id !== "formal",
  );
  expect([...owned].sort()).toEqual([...skippable].sort());
  expect(new Set(owned).size).toBe(owned.length);
});

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: unknown;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  "continue-on-error"?: unknown;
};

type Workflow = {
  jobs: Record<
    string,
    { name?: string; if?: unknown; needs?: string[]; steps: Step[] }
  >;
};

const ciWorkflow: Workflow = parse(
  readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"),
);

function gate(job: CiJob): string {
  return `steps.scope.outputs.${job} == 'true'`;
}

function expressionOf(condition: unknown): string {
  const text = String(condition ?? "").trim();
  return text.startsWith("${{") && text.endsWith("}}")
    ? text.slice(3, -2).trim()
    : text;
}

function scopeProblems(workflow: Workflow): string[] {
  return jobs.flatMap((job) => {
    const steps = workflow.jobs[job]?.steps ?? [];
    const scopeAt = steps.findIndex(({ id }) => id === "scope");
    const scope = steps[scopeAt];
    if (scope === undefined) return [`${job}: no step has the id scope`];
    const problems: string[] = [];
    if (scope.run !== "node scripts/ci-scope.ts") {
      problems.push(
        `${job}: the scope step does not run node scripts/ci-scope.ts`,
      );
    }
    if (scope.if !== undefined || scope["continue-on-error"] !== undefined) {
      problems.push(`${job}: the scope step has an if or continue-on-error`);
    }
    const earlier = steps.slice(0, scopeAt);
    if (!earlier.some(({ run }) => run === "pnpm install --frozen-lockfile")) {
      problems.push(`${job}: the scope step runs before pnpm install`);
    }
    for (const step of earlier) {
      const setsUpTheScopeStep =
        step.uses?.startsWith("actions/checkout@") ||
        step.uses?.startsWith("actions/setup-node@") ||
        step.run?.startsWith("npm install --global pnpm@") ||
        step.run === "pnpm install --frozen-lockfile";
      if (!setsUpTheScopeStep) {
        problems.push(
          `${job}: ${step.name ?? step.run ?? step.uses} runs before the scope step decides`,
        );
      }
    }
    const later = steps.slice(scopeAt + 1);
    for (const step of later.slice(0, -1)) {
      const condition = expressionOf(step.if);
      const conjuncts = condition.split("&&").map((part) => part.trim());
      if (condition.includes("||") || !conjuncts.includes(gate(job))) {
        problems.push(
          `${job}: ${step.name ?? step.run ?? step.uses} is not gated by ${gate(job)}`,
        );
      }
    }
    const last = later.at(-1);
    if (
      last?.run !== "node scripts/ci-scope.ts report" ||
      last.if !== `steps.scope.outputs.${job} != 'true'` ||
      !isDeepStrictEqual(last.env, {
        CI_SCOPE_RUNS: `\${{ steps.scope.outputs.${job} }}`,
        CI_SCOPE_REASON: `\${{ steps.scope.outputs.${job}-reason }}`,
      })
    ) {
      problems.push(`${job}: the last step is not the out-of-scope report`);
    }
    return problems;
  });
}

test("in each heavy job of ci.yml, every step after the scope step runs only when the scope says so, and the last step reports an out-of-scope decision", () => {
  expect(scopeProblems(ciWorkflow)).toEqual([]);
});

test("the gate check reports a heavy step placed before the scope step", () => {
  const changed = structuredClone(ciWorkflow);
  const steps = changed.jobs.image?.steps ?? [];
  steps.splice(
    steps.findIndex(({ id }) => id === "scope"),
    0,
    { run: "scripts/compose-smoke.sh" },
  );
  expect(scopeProblems(changed)).toEqual([
    "image: scripts/compose-smoke.sh runs before the scope step decides",
  ]);
});

test("the gate check reports an ungated step, a gate joined with ||, and a scope step that may fail quietly", () => {
  const changed = structuredClone(ciWorkflow);
  const step = (job: CiJob, run: string) => {
    const found = changed.jobs[job]?.steps.find((each) => each.run === run);
    if (found === undefined) throw new Error(`${job} has no step ${run}`);
    return found;
  };
  delete step("e2e", "pnpm e2e").if;
  step("image", "cosign version").if =
    "always() || steps.scope.outputs.image == 'true'";
  step("e2e-browsers", "node scripts/ci-scope.ts")["continue-on-error"] = true;
  expect(scopeProblems(changed)).toEqual([
    "e2e: pnpm e2e is not gated by steps.scope.outputs.e2e == 'true'",
    "e2e-browsers: the scope step has an if or continue-on-error",
    "image: cosign version is not gated by steps.scope.outputs.image == 'true'",
  ]);
});

test("the check, e2e and image jobs keep their ids as their names, no heavy job is conditional or needs another, publish still needs all four, and the check job is never scoped", () => {
  const { jobs: ciJobsInWorkflow } = ciWorkflow;
  expect(Object.keys(ciJobsInWorkflow)).toEqual(
    expect.arrayContaining([
      "check",
      "e2e",
      "e2e-browsers",
      "image",
      "publish",
    ]),
  );
  for (const job of ["check", "e2e", "e2e-browsers", "image"]) {
    expect(ciJobsInWorkflow[job]?.if, job).toBeUndefined();
    expect(ciJobsInWorkflow[job]?.needs, job).toBeUndefined();
  }
  for (const job of ["check", "e2e", "image"]) {
    expect(ciJobsInWorkflow[job]?.name, job).toBeUndefined();
  }
  expect(ciJobsInWorkflow.publish?.needs).toEqual([
    "check",
    "e2e",
    "e2e-browsers",
    "image",
  ]);
  expect(
    JSON.stringify(ciJobsInWorkflow.check?.steps).includes("ci-scope"),
  ).toBe(false);
});

test("each heavy job checks out enough history to hold both parents of the merge commit", () => {
  const fetchDepth = (job: CiJob) =>
    ciWorkflow.jobs[job]?.steps.find(({ uses }) =>
      uses?.startsWith("actions/checkout@"),
    )?.with?.["fetch-depth"];
  for (const job of ["e2e", "e2e-browsers"] as const) {
    const depth = Number(fetchDepth(job));
    expect(depth === 0 || depth >= 2, `${job} fetch-depth ${depth}`).toBe(true);
  }
  expect(fetchDepth("image")).toBe(0);
});
