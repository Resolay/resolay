import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test, vi } from "vitest";
import { parse } from "yaml";
import {
  browsersOfTheMatrix,
  type CiJob,
  ciJobs,
  reportProblem,
  type stepsThatRunFromNode,
} from "./ci-scope.ts";
import {
  checkOrder,
  checks,
  e2eProjects,
  formalWorkflow,
  globPattern,
  plan,
  playwrightFileFilter,
  projectOf,
  readFormalPaths,
  specFilesIn,
  specOfTheCapturesProject,
  specOnEveryBrowser,
  specsOfEveryScreen,
  specsThatRun,
  webScreens,
  webUnitTests,
} from "./preflight-rules.ts";

vi.setConfig({ testTimeout: 60_000 });

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("ci-scope.ts", import.meta.url));
const jobs = Object.keys(ciJobs) as CiJob[];
const specsOfThisRepository = specFilesIn(root);

const shared = mkdtempSync(join(tmpdir(), "resolay-ci-scope-"));
afterAll(() => rmSync(shared, { recursive: true, force: true }));

function temporaryDirectory(prefix: string): string {
  return mkdtempSync(join(shared, prefix));
}

const emptyGlobalConfig = join(shared, "empty.gitconfig");
writeFileSync(emptyGlobalConfig, "");

const recordSeparator = "\x1e";
const stubs = join(shared, "bin");
mkdirSync(stubs);
writeFileSync(
  join(stubs, "pnpm"),
  [
    "#!/bin/sh",
    `printf '%s\\0' pnpm "$@" >> "$CI_SCOPE_TEST_CALLS"`,
    `printf '\\036' >> "$CI_SCOPE_TEST_CALLS"`,
    "",
  ].join("\n"),
);
chmodSync(join(stubs, "pnpm"), 0o755);

const isolatedGit: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith("GIT_") &&
        !name.startsWith("GITHUB_") &&
        !name.startsWith("CI_SCOPE_"),
    ),
  ),
  PATH: `${stubs}:${process.env.PATH ?? ""}`,
  GIT_CONFIG_GLOBAL: emptyGlobalConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  XDG_CONFIG_HOME: shared,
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

const screenSources = [
  ...new Set(Object.values(webScreens).flatMap(({ sources }) => sources)),
];

const filesOfTheBase = [
  ...specsOfThisRepository,
  ...screenSources,
  "apps/web/e2e/api.ts",
  "apps/web/playwright.config.ts",
  "apps/web/src/api.ts",
  "apps/web/src/inbox.test.ts",
  "apps/web/src/router.tsx",
  "apps/web/src/shell/app-shell.tsx",
  "apps/web/src/ui/button.tsx",
  "apps/server/src/service.ts",
  "docs/guide/intro.md",
  "package.json",
  "pnpm-lock.yaml",
  "scripts/markdown-links.test.ts",
  "scripts/ci-scope.test.ts",
  "scripts/docs-deploy.test.ts",
  "scripts/preflight.test.ts",
  "apps/server/test/configuration-docs.test.ts",
  "LICENSE",
  "apps/web/scripts/team-labels.test.ts",
  ".github/workflows/ci.yml",
];

const baseRepository = join(shared, "base");
mkdirSync(baseRepository);
git(baseRepository, "init", "--quiet", "--initial-branch=main");
write(
  baseRepository,
  Object.fromEntries(filesOfTheBase.map((path) => [path, lines(path)])),
);
mkdirSync(join(baseRepository, dirname(formalWorkflow)), { recursive: true });
copyFileSync(join(root, formalWorkflow), join(baseRepository, formalWorkflow));
git(baseRepository, "add", "--all");
git(baseRepository, "commit", "--quiet", "--message", "base");

function repository({ formal = true } = {}): string {
  const directory = join(
    temporaryDirectory("resolay-ci-scope-git-"),
    "repository",
  );
  git(shared, "clone", "--quiet", "--local", baseRepository, directory);
  if (!formal) {
    git(directory, "rm", "--quiet", formalWorkflow);
    git(directory, "commit", "--quiet", "--message", "no formal workflow");
  }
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

function commitOn(directory: string, branch: string, edits: Edit[]): string {
  git(directory, "switch", "--quiet", "--create", branch, "main");
  for (const change of edits) {
    change(directory);
    git(directory, "add", "--all");
    git(directory, "commit", "--quiet", "--allow-empty", "--message", "change");
  }
  return git(directory, "rev-parse", "HEAD");
}

type PullRequest = { directory: string; base: string; head: string };

function pullRequest(
  edits: Edit[],
  options: { formal?: boolean } = {},
): PullRequest {
  const directory = repository(options);
  const base = git(directory, "rev-parse", "main");
  return { directory, base, head: commitOn(directory, "feature", edits) };
}

function eventEnvironment(
  { base, head }: { base?: string; head?: string },
  event: string | "no event name" = "pull_request",
): NodeJS.ProcessEnv {
  return {
    ...isolatedGit,
    ...(event === "no event name" ? {} : { GITHUB_EVENT_NAME: event }),
    ...(base === undefined ? {} : { CI_SCOPE_BASE_SHA: base }),
    ...(head === undefined ? {} : { CI_SCOPE_HEAD_SHA: head }),
  };
}

type Exit = { status: number; stdout: string; stderr: string };

function cli(args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  return new Promise<Exit>((resolve) => {
    execFile(
      process.execPath,
      [script, ...args],
      { cwd, env, encoding: "utf8" },
      (error, stdout, stderr) => {
        const status =
          error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        resolve({ status, stdout, stderr });
      },
    );
  });
}

type StepFromNode = (typeof stepsThatRunFromNode)[number];
type Launched = string[][] | "not selected";

const jobOfStep: Record<StepFromNode, CiJob> = {
  tests: "check",
  e2e: "e2e",
  captures: "e2e",
  "e2e-browsers": "e2e-browsers",
};

async function decideJob(job: CiJob, env: NodeJS.ProcessEnv, cwd: string) {
  const files = temporaryDirectory("resolay-ci-scope-files-");
  const output = join(files, "output");
  const summary = join(files, "summary.md");
  const exit = await cli(
    ["decide", job],
    { ...env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    cwd,
  );
  return {
    exit,
    output: existsSync(output) ? readFileSync(output, "utf8") : "",
    summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
  };
}

function readOutputs(output: string): Record<string, string> {
  return Object.fromEntries(
    output
      .trimEnd()
      .split("\n")
      .map((line) => {
        const [name = "", value = ""] = line.split("=");
        return [name, value] as const;
      }),
  );
}

async function launchedBy(
  step: StepFromNode,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<Launched> {
  const calls = join(temporaryDirectory("resolay-ci-scope-calls-"), "calls");
  const exit = await cli(
    ["run", step],
    { ...env, CI_SCOPE_TEST_CALLS: calls, CI_SCOPE_BROWSER: "firefox" },
    cwd,
  );
  if (exit.status === 1 && exit.stdout.includes("does not select")) {
    expect(existsSync(calls), `${step} started nothing`).toBe(false);
    return "not selected";
  }
  expect(exit, `run ${step}`).toMatchObject({ status: 0 });
  return readFileSync(calls, "utf8")
    .split(recordSeparator)
    .slice(0, -1)
    .map((call) => call.split("\0").slice(0, -1));
}

const everySpecOnChromium = [["pnpm", "e2e"]];
const playwrightTest = [
  "pnpm",
  "--filter",
  "@resolay/web",
  "--fail-if-no-match",
  "exec",
  "playwright",
  "test",
];
const chromiumProjects = [
  "--project=first run",
  "--project=workspace",
  "--project=acceptance",
];
const firefox = [...playwrightTest, "--project=firefox"];
const everyVitestTest = [["pnpm", "test", "--maxWorkers=3"]];
const wholeProjects = (...projects: string[]) => [
  [
    "pnpm",
    "exec",
    "vitest",
    "run",
    ...projects.map((project) => `--project=${project}`),
    "--maxWorkers=3",
  ],
];
const pinnedIn = (project: string, ...files: string[]) => [
  [
    "pnpm",
    "exec",
    "vitest",
    "run",
    `--project=${project}`,
    ...files,
    "--maxWorkers=3",
  ],
];
const theScriptsProject = wholeProjects("scripts");
const theWebAndScriptsProjects = wholeProjects("@resolay/web", "scripts");

type Specs = string[] | "every spec" | "not selected";

function specsLaunched(
  launched: Launched,
  whole: string[][],
  narrowedPrefix: string[],
  inRepository: readonly string[],
): Specs {
  if (launched === "not selected") return launched;
  if (JSON.stringify(launched) === JSON.stringify(whole)) return "every spec";
  expect(launched).toHaveLength(1);
  const [argv = []] = launched;
  expect(argv.slice(0, narrowedPrefix.length)).toEqual(narrowedPrefix);
  const filters = argv.slice(narrowedPrefix.length);
  expect(filters.length).toBeGreaterThan(0);
  return filters
    .map((filter) => {
      const matched = inRepository.filter((spec) =>
        new RegExp(filter, "gi").test(`/checkout/${spec}`),
      );
      expect(matched, `${filter} selects one spec file`).toHaveLength(1);
      return String(matched[0])
        .slice("apps/web/e2e/".length)
        .replace(/\.spec\.ts$/, "");
    })
    .sort();
}

async function ciRun(
  env: NodeJS.ProcessEnv,
  directory: string,
  afterTheDecision: () => NodeJS.ProcessEnv = () => env,
) {
  const decisions = await Promise.all(
    jobs.map((job) => decideJob(job, env, directory)),
  );
  const outputs = Object.fromEntries(
    decisions.map(({ output }, index) => [jobs[index], readOutputs(output)]),
  ) as Record<CiJob, Record<string, string>>;
  const envOfTheSteps = afterTheDecision();
  const launch = (step: StepFromNode) =>
    launchedBy(
      step,
      { ...envOfTheSteps, CI_SCOPE_WHOLE: outputs[jobOfStep[step]].whole },
      directory,
    );
  const [tests, e2e, captures, onFirefox] = await Promise.all([
    launch("tests"),
    launch("e2e"),
    launch("captures"),
    launch("e2e-browsers"),
  ]);
  for (const { exit, output } of decisions) {
    expect(exit.status).toBe(0);
    expect(output).toMatch(/^(?:[a-z0-9-]+=(?:true|false)\n)+$/);
  }
  const gates: Record<string, boolean> = Object.fromEntries(
    jobs.flatMap((job) =>
      Object.keys(ciJobs[job]).map((gate) => [
        gate,
        outputs[job][gate] === "true",
      ]),
    ),
  );
  const inRepository = specFilesIn(directory);
  const result = {
    gates,
    tests,
    e2e: specsLaunched(
      e2e,
      everySpecOnChromium,
      [...playwrightTest, ...chromiumProjects],
      inRepository,
    ),
    firefox: specsLaunched(onFirefox, [firefox], firefox, inRepository),
    captures,
    summaries: Object.fromEntries(
      decisions.map(({ summary }, index) => [jobs[index], summary]),
    ) as Record<CiJob, string>,
    stdout: Object.fromEntries(
      decisions.map(({ exit }, index) => [jobs[index], exit.stdout]),
    ) as Record<CiJob, string>,
  };
  expect(
    {
      tests: tests !== "not selected",
      e2e: e2e !== "not selected",
      captures: captures !== "not selected",
      "e2e-browsers": onFirefox !== "not selected",
      build: e2e !== "not selected" || captures !== "not selected",
    },
    "each gate is true exactly when its step would start something",
  ).toEqual({
    tests: gates.tests,
    e2e: gates.e2e,
    captures: gates.captures,
    "e2e-browsers": gates["e2e-browsers"],
    build: gates.build,
  });
  return result;
}

function ciRunOf(edits: Edit[]) {
  const { directory, base, head } = pullRequest(edits);
  return ciRun(eventEnvironment({ base, head }), directory);
}

const everyScreen = ["accessibility", "acceptance-layout", "keyboard-only"];
const sorted = (...names: string[]) => [...names].sort();

type Expected = {
  e2e: Specs;
  firefox: Specs;
  captures: boolean;
  image: boolean;
  docs: boolean;
  tests: Launched;
};

const everything: Expected = {
  e2e: "every spec",
  firefox: "every spec",
  captures: true,
  image: true,
  docs: true,
  tests: everyVitestTest,
};

function expectRun(
  run: Awaited<ReturnType<typeof ciRun>>,
  expected: Expected,
): void {
  expect({
    e2e: run.e2e,
    firefox: run.firefox,
    captures: run.gates.captures,
    image: run.gates.image,
    docs: run.gates.docs,
    tests: run.tests,
  }).toEqual(expected);
}

test.concurrent.each<[string, Edit[], Expected]>([
  [
    "one changed screen source runs only that screen's specs and the acceptance specs, which visit every screen",
    [edit("apps/web/src/screens/activity.tsx")],
    {
      e2e: sorted("activity", ...everyScreen),
      firefox: "not selected",
      captures: true,
      image: true,
      docs: false,
      tests: theWebAndScriptsProjects,
    },
  ],
  [
    "a module that only one screen imports selects that screen's specs",
    [edit("apps/web/src/timeline.ts")],
    {
      e2e: sorted(
        "activity",
        "agents",
        "compose-and-commands",
        "first-run",
        "identifiers",
        "inbox",
        "markdown",
        "my-tasks",
        "offline",
        "projects",
        "relay",
        "shell",
        "task-detail",
        "task-outcome-field",
        "task-views",
        ...everyScreen,
      ),
      firefox: sorted("inbox", "offline"),
      captures: true,
      image: true,
      docs: false,
      tests: theWebAndScriptsProjects,
    },
  ],
  [
    "the project screen runs the spec that links tasks to a project",
    [edit("apps/web/src/screens/outcome.tsx")],
    {
      e2e: sorted(
        "project-visibility",
        "projects",
        "task-outcome-field",
        ...everyScreen,
      ),
      firefox: "not selected",
      captures: true,
      image: true,
      docs: false,
      tests: theWebAndScriptsProjects,
    },
  ],
  [
    "the team screen runs the spec that opens New task from it",
    [edit("apps/web/src/screens/team.tsx")],
    {
      e2e: sorted(
        "accent",
        "compose-and-commands",
        "identifiers",
        "relay",
        "settings",
        "shell",
        "statuses",
        "task-detail",
        "task-key-column",
        "task-outcome-field",
        "task-views",
        "team-create",
        "team-urls",
        "two-factor",
        ...everyScreen,
      ),
      firefox: "not selected",
      captures: true,
      image: true,
      docs: false,
      tests: theWebAndScriptsProjects,
    },
  ],
  [
    "a screen whose specs include ones that every browser runs passes Firefox only those",
    [edit("apps/web/src/screens/notifications.tsx")],
    {
      e2e: sorted(
        "chat-channels",
        "email",
        "inbox",
        "push",
        "settings",
        "shell",
        ...everyScreen,
      ),
      firefox: sorted("inbox", "push"),
      captures: true,
      image: true,
      docs: false,
      tests: theWebAndScriptsProjects,
    },
  ],
  [
    "a file that two screens render selects the specs of both",
    [edit("apps/web/src/screens/chat-channels.tsx")],
    {
      e2e: sorted(
        "chat-channels",
        "email",
        "identifiers",
        "inbox",
        "push",
        "relay",
        "settings",
        "shell",
        "statuses",
        "team-create",
        "team-urls",
        ...everyScreen,
      ),
      firefox: sorted("inbox", "push"),
      captures: true,
      image: true,
      docs: false,
      tests: theWebAndScriptsProjects,
    },
  ],
  [
    "one changed spec runs only that spec, without the captures, and Vitest runs the scripts project",
    [edit("apps/web/e2e/members.spec.ts")],
    {
      e2e: ["members"],
      firefox: "not selected",
      captures: false,
      image: false,
      docs: false,
      tests: theScriptsProject,
    },
  ],
  [
    "a changed spec that every browser runs also runs on Firefox",
    [edit("apps/web/e2e/push.spec.ts")],
    {
      e2e: ["push"],
      firefox: ["push"],
      captures: false,
      image: false,
      docs: false,
      tests: theScriptsProject,
    },
  ],
  [
    "a spec added by the pull request runs as the only spec",
    [edit("apps/web/e2e/brand-new.spec.ts")],
    {
      e2e: ["brand-new"],
      firefox: "not selected",
      captures: false,
      image: false,
      docs: false,
      tests: theScriptsProject,
    },
  ],
  [
    "several screens and specs run the union of their specs",
    [
      edit("apps/web/src/screens/activity.tsx"),
      edit("apps/web/src/screens/webhooks.tsx"),
      edit("apps/web/e2e/members.spec.ts"),
    ],
    {
      e2e: sorted(
        "activity",
        "members",
        "settings",
        "webhooks",
        ...everyScreen,
      ),
      firefox: "not selected",
      captures: true,
      image: true,
      docs: false,
      tests: theWebAndScriptsProjects,
    },
  ],
  [
    "a Markdown page runs no browser job and no image job, and Vitest runs only the scripts project, which holds the Markdown link test",
    [edit("docs/guide/x.md")],
    {
      e2e: "not selected",
      firefox: "not selected",
      captures: false,
      image: false,
      docs: true,
      tests: theScriptsProject,
    },
  ],
  [
    "a web unit test runs no spec, because the built app does not hold it",
    [edit("apps/web/src/inbox.test.ts")],
    {
      e2e: "not selected",
      firefox: "not selected",
      captures: false,
      image: false,
      docs: false,
      tests: theWebAndScriptsProjects,
    },
  ],
  [
    "a screen and a docs page together still run only that screen's specs",
    [edit("apps/web/src/screens/setup.tsx"), edit("docs/guide/x.md")],
    {
      e2e: sorted("first-run", ...everyScreen),
      firefox: "not selected",
      captures: true,
      image: true,
      docs: true,
      tests: theWebAndScriptsProjects,
    },
  ],
])("on a pull request, %s", async (_, edits, expected) => {
  expectRun(await ciRunOf(edits), expected);
});

const wholeSuite = {
  e2e: "every spec",
  firefox: "every spec",
  captures: true,
  image: true,
  docs: false,
} as const;

test.concurrent.each<[string, Edit[], Expected]>([
  [
    "a shared ui component",
    [edit("apps/web/src/ui/button.tsx")],
    { ...wholeSuite, tests: theWebAndScriptsProjects },
  ],
  [
    "the app shell",
    [edit("apps/web/src/shell/app-shell.tsx")],
    { ...wholeSuite, tests: theWebAndScriptsProjects },
  ],
  [
    "the router",
    [edit("apps/web/src/router.tsx")],
    { ...wholeSuite, tests: theWebAndScriptsProjects },
  ],
  [
    "the API client that every screen imports",
    [edit("apps/web/src/api.ts")],
    { ...wholeSuite, tests: theWebAndScriptsProjects },
  ],
  [
    "a web source file the table does not name",
    [edit("apps/web/src/screens/brand-new.tsx")],
    { ...wholeSuite, tests: theWebAndScriptsProjects },
  ],
  [
    "a screen together with a shared file",
    [
      edit("apps/web/src/screens/activity.tsx"),
      edit("apps/web/src/ui/button.tsx"),
    ],
    { ...wholeSuite, tests: theWebAndScriptsProjects },
  ],
  [
    "a renamed spec",
    [rename("apps/web/e2e/members.spec.ts", "apps/web/e2e/people.spec.ts")],
    { ...wholeSuite, image: false, tests: theScriptsProject },
  ],
  [
    "a deleted spec",
    [remove("apps/web/e2e/members.spec.ts")],
    { ...wholeSuite, image: false, tests: theScriptsProject },
  ],
  [
    "the captures spec, which pnpm e2e does not run",
    [edit("apps/web/e2e/captures.spec.ts")],
    { ...wholeSuite, image: false, tests: theScriptsProject },
  ],
  [
    "a new spec whose name puts it in the captures project",
    [edit("apps/web/e2e/admin/more-captures.spec.ts")],
    { ...wholeSuite, image: false, tests: theScriptsProject },
  ],
  [
    "a server source file",
    [edit("apps/server/src/service.ts")],
    { ...wholeSuite, tests: wholeProjects("@resolay/server", "scripts") },
  ],
])(
  "on a pull request, %s runs every spec on every browser",
  async (_, edits, expected) => {
    expectRun(await ciRunOf(edits), expected);
  },
);

test("a deleted file that selects no test when edited, such as LICENSE, runs the scripts project, whose tests read the layout of the repository, and no browser or image job", async () => {
  const run = await ciRunOf([remove("LICENSE")]);
  expectRun(run, {
    e2e: "not selected",
    firefox: "not selected",
    captures: false,
    image: false,
    docs: false,
    tests: theScriptsProject,
  });
  expect(run.summaries.check).toContain(
    "- tests: runs tests, selected by `LICENSE`",
  );
});

test("a pinned test of a project that does not run whole runs as a file of its project, after the whole projects", async () => {
  const run = await ciRunOf([edit("docs/install/configuration.md")]);
  expect(run.tests).toEqual([
    ...theScriptsProject,
    ...pinnedIn(
      "@resolay/server",
      "apps/server/test/configuration-docs.test.ts",
    ),
  ]);
});

test("the summary names a pinned test file that the checkout does not hold", async () => {
  const run = await ciRunOf([edit("TESTING.md")]);
  expect(run.tests).toEqual(theScriptsProject);
  expect(run.summaries.check).toContain(
    "  - not run, because the checkout does not hold 1 test file that the rules pin: `scripts/authentik-checklist-config.test.ts`",
  );
});

test("on a pull request, a deleted screen file runs every spec and the web and scripts projects", async () => {
  const run = await ciRunOf([remove("apps/web/src/screens/activity.tsx")]);
  expectRun(run, {
    ...wholeSuite,
    tests: theWebAndScriptsProjects,
  });
});

test("a package source runs the projects whose tests import it, the scripts project among them, and never vitest related", async () => {
  const run = await ciRunOf([edit("packages/sdk/src/client.ts")]);
  expect(run.tests).toEqual(
    wholeProjects(
      "@resolay/mcp",
      "@resolay/sdk",
      "@resolay/server",
      "@resolay/web",
      "scripts",
    ),
  );
});

test("a decision that fails still counts the spec files of the checkout in its summary", async () => {
  const { directory, base, head } = pullRequest([edit("docs/guide/x.md")]);
  writeFileSync(join(directory, formalWorkflow), "on: [\n");
  const { summary, output } = await decideJob(
    "e2e",
    eventEnvironment({ base, head }),
    directory,
  );
  const total = specsOfThisRepository.length - 1;
  expect(output).toBe("build=true\ne2e=true\ncaptures=true\nwhole=true\n");
  expect(summary).toContain("Everything runs, because ");
  expect(summary).toContain(`  - every spec file runs (${total} of ${total})`);
});

test("a spec in a folder below e2e whose name Firefox and WebKit match runs on those browsers too, as playwright.config.ts matches it", async () => {
  const run = await ciRunOf([edit("apps/web/e2e/mobile/push.spec.ts")]);
  expect(run.e2e).toEqual(["mobile/push"]);
  expect(run.firefox).toEqual(["mobile/push"]);
});

test.concurrent.each<[string, Edit[]]>([
  ["an e2e helper", [edit("apps/web/e2e/api.ts")]],
  [
    "a new file under apps/web/e2e that is not a spec",
    [edit("apps/web/e2e/new-helper.ts")],
  ],
  ["the Playwright config", [edit("apps/web/playwright.config.ts")]],
  ["a path no rule matches", [edit("mystery/file.bin")]],
  ["package.json", [edit("package.json")]],
  ["the lockfile", [edit("pnpm-lock.yaml")]],
  ["the CI workflow", [edit(".github/workflows/ci.yml")]],
  ["the scope script", [edit("scripts/ci-scope.ts")]],
  ["the preflight rules", [edit("scripts/preflight-rules.ts")]],
  [
    "a screen together with package.json",
    [edit("apps/web/src/screens/activity.tsx"), edit("package.json")],
  ],
  ["a pull request without a change", [nothing]],
  [
    "a file replaced by a symbolic link, which git reports as a type change",
    [replaceWithSymbolicLink("docs/guide/intro.md")],
  ],
])("on a pull request, %s runs everything", async (_, edits) => {
  const run = await ciRunOf(edits);
  expectRun(run, everything);
  expect(run.summaries.e2e).toContain("Everything runs, because ");
});

test.concurrent.each([
  "push",
  "merge_group",
  "workflow_call",
  "workflow_dispatch",
  "pull_request_target",
  "schedule",
  "",
  "no event name",
])(
  "the event %j runs everything, even for a docs-only change with both SHAs set",
  async (event) => {
    const { directory, base, head } = pullRequest([edit("docs/guide/x.md")]);
    const env = eventEnvironment({ base, head }, event);
    expect(env.GITHUB_EVENT_NAME).toBe(
      event === "no event name" ? undefined : event,
    );
    expectRun(await ciRun(env, directory), everything);
  },
);

const unresolvable = "f".repeat(40);

test.concurrent.each<
  [string, (pull: PullRequest) => { base?: string; head?: string }]
>([
  ["a missing base SHA", ({ head }) => ({ head })],
  ["a missing head SHA", ({ base }) => ({ base })],
  ["an empty base SHA", ({ head }) => ({ base: "", head })],
  ["a branch name as the base", ({ head }) => ({ base: "main", head })],
  [
    "a short SHA as the head",
    ({ base, head }) => ({ base, head: head.slice(0, 12) }),
  ],
  [
    "an option in place of the base SHA",
    ({ head }) => ({ base: "--output=stolen", head }),
  ],
  [
    "a base SHA that names no commit of the clone",
    ({ head }) => ({ base: unresolvable, head }),
  ],
  [
    "a head SHA that names no commit of the clone",
    ({ base }) => ({ base, head: unresolvable }),
  ],
])("%s runs everything, even for a docs-only change", async (_, shas) => {
  const pull = pullRequest([edit("docs/guide/x.md")]);
  const run = await ciRun(eventEnvironment(shas(pull)), pull.directory);
  expectRun(run, everything);
  expect(existsSync(join(pull.directory, "stolen"))).toBe(false);
});

test("a head that shares no history with the base has no merge base and runs everything", async () => {
  const { directory, base } = pullRequest([edit("docs/guide/x.md")]);
  git(directory, "switch", "--quiet", "--orphan", "unrelated");
  git(directory, "commit", "--quiet", "--allow-empty", "--message", "root");
  const head = git(directory, "rev-parse", "HEAD");
  const run = await ciRun(eventEnvironment({ base, head }), directory);
  expectRun(run, everything);
  expect(run.summaries.image).toContain("git merge-base found no merge base");
});

test("when git cannot start, everything runs, even for a docs-only change", async () => {
  const { directory, base, head } = pullRequest([edit("docs/guide/x.md")]);
  const env = { ...eventEnvironment({ base, head }), PATH: stubs };
  expectRun(await ciRun(env, directory), everything);
});

test.concurrent.each([
  ["a screen", "apps/web/src/screens/activity.tsx"],
  ["a docs page", "docs/guide/x.md"],
])(
  "when git cannot start for the scope step and works again for the later steps, a change to %s still runs everything",
  async (_, path) => {
    const { directory, base, head } = pullRequest([edit(path)]);
    const working = eventEnvironment({ base, head });
    const run = await ciRun(
      { ...working, PATH: stubs },
      directory,
      () => working,
    );
    expectRun(run, everything);
    expect(run.summaries.e2e).toContain("Everything runs, because ");
  },
);

test("when git works for the scope step and cannot start for the later steps, the steps it selected run everything", async () => {
  const { directory, base, head } = pullRequest([
    edit("apps/web/src/screens/notifications.tsx"),
  ]);
  const working = eventEnvironment({ base, head });
  const run = await ciRun(working, directory, () => ({
    ...working,
    PATH: stubs,
  }));
  expect(run.summaries.e2e).toContain("A selection runs: ");
  expect(run.tests).toEqual(everyVitestTest);
  expect(run.e2e).toBe("every spec");
  expect(run.firefox).toBe("every spec");
});

test("a spec that the table names and only the scope step misses still runs every spec", async () => {
  const { directory, base, head } = pullRequest([
    edit("apps/web/src/screens/activity.tsx"),
  ]);
  const env = eventEnvironment({ base, head });
  const missing = "apps/web/e2e/keyboard-only.spec.ts";
  rmSync(join(directory, missing));
  const run = await ciRun(env, directory, () => {
    git(directory, "restore", missing);
    return env;
  });
  expect(run.e2e).toBe("every spec");
  expect(run.tests).toEqual(theWebAndScriptsProjects);
});

test.concurrent.each([undefined, "", "False", "false ", "0"])(
  "a step whose CI_SCOPE_WHOLE is %j runs everything",
  async (whole) => {
    const { directory, base, head } = pullRequest([
      edit("apps/web/src/screens/activity.tsx"),
    ]);
    const env = { ...eventEnvironment({ base, head }), CI_SCOPE_WHOLE: whole };
    expect(await launchedBy("e2e", env, directory)).toEqual(
      everySpecOnChromium,
    );
    expect(await launchedBy("tests", env, directory)).toEqual(everyVitestTest);
  },
);

test("a shallow clone that lacks the base commit runs everything", async () => {
  const { directory, base, head } = pullRequest([edit("docs/guide/x.md")]);
  const clone = join(temporaryDirectory("resolay-ci-scope-clone-"), "clone");
  git(
    directory,
    "clone",
    "--quiet",
    "--depth=1",
    "--branch=feature",
    `file://${directory}`,
    clone,
  );
  expect(git(clone, "rev-parse", "HEAD")).toBe(head);
  expectRun(await ciRun(eventEnvironment({ base, head }), clone), everything);
});

test("a repository without formal.yml runs everything, even for a docs-only change", async () => {
  const { directory, base, head } = pullRequest([edit("docs/guide/x.md")], {
    formal: false,
  });
  expectRun(
    await ciRun(eventEnvironment({ base, head }), directory),
    everything,
  );
});

test("a spec that the table names and the checkout lacks runs every spec", async () => {
  const { directory, base, head } = pullRequest([
    edit("apps/web/src/screens/activity.tsx"),
  ]);
  rmSync(join(directory, "apps/web/e2e/keyboard-only.spec.ts"));
  const run = await ciRun(eventEnvironment({ base, head }), directory);
  expect(run.e2e).toBe("every spec");
});

test("a pull request of several commits runs the union of what its commits change, and a later docs commit does not narrow it", async () => {
  const run = await ciRunOf([
    edit("apps/web/src/screens/activity.tsx"),
    edit("apps/web/e2e/members.spec.ts"),
    edit("docs/guide/intro.md"),
  ]);
  expect(run.e2e).toEqual(sorted("activity", "members", ...everyScreen));
  expect(run.gates.docs).toBe(true);
});

test("the comparison starts at the merge base, so what the base branch changed after the branch point selects nothing", async () => {
  const { directory, head } = pullRequest([
    edit("apps/web/src/screens/activity.tsx"),
  ]);
  const mergeBase = git(directory, "rev-parse", "main");
  git(directory, "switch", "--quiet", "main");
  edit("apps/server/src/service.ts")(directory);
  edit("package.json")(directory);
  git(directory, "add", "--all");
  git(directory, "commit", "--quiet", "--message", "the base moves on");
  const base = git(directory, "rev-parse", "main");
  git(directory, "switch", "--quiet", "feature");
  const run = await ciRun(eventEnvironment({ base, head }), directory);
  expect(run.e2e).toEqual(sorted("activity", ...everyScreen));
  expect(run.summaries.e2e).toContain(
    `Compared merge base \`${mergeBase}\` with head \`${head}\`.`,
  );
});

test("the decision of a job is printed and written to the step summary: the commits compared, the spec files with their count of the total, and the paths that selected each", async () => {
  const { directory, base, head } = pullRequest([
    edit("apps/web/src/screens/activity.tsx"),
    edit("apps/web/e2e/members.spec.ts"),
  ]);
  const run = await ciRun(eventEnvironment({ base, head }), directory);
  const total = specsThatRun("e2e", specFilesIn(directory)).length;
  expect(total).toBe(specsOfThisRepository.length - 1);
  expect(run.summaries.e2e).toBe(run.stdout.e2e);
  expect(run.summaries.e2e).toBe(
    [
      "### CI scope of e2e",
      "",
      `Compared merge base \`${base}\` with head \`${head}\`.`,
      "",
      "A selection runs: 3 of 3 gated step groups of this job.",
      "",
      "- build: runs e2e, captures, selected by `apps/web/e2e/members.spec.ts`, `apps/web/src/screens/activity.tsx`",
      "- e2e: runs e2e, selected by `apps/web/e2e/members.spec.ts`, `apps/web/src/screens/activity.tsx`",
      `  - 5 of ${total} spec files run`,
      "    - `apps/web/e2e/members.spec.ts`, selected by `apps/web/e2e/members.spec.ts`",
      "    - `apps/web/e2e/activity.spec.ts`, selected by `apps/web/src/screens/activity.tsx`",
      "    - `apps/web/e2e/accessibility.spec.ts`, selected by `apps/web/src/screens/activity.tsx`",
      "    - `apps/web/e2e/acceptance-layout.spec.ts`, selected by `apps/web/src/screens/activity.tsx`",
      "    - `apps/web/e2e/keyboard-only.spec.ts`, selected by `apps/web/src/screens/activity.tsx`",
      "- captures: runs captures, selected by `apps/web/src/screens/activity.tsx`",
      "",
    ].join("\n"),
  );
  expect(run.summaries["e2e-browsers"]).toContain(
    "- e2e-browsers: out of scope, because no changed path selects e2e-browsers",
  );
  expect(run.summaries.check).toContain(
    "  - every test of 2 Vitest projects: `@resolay/web`, `scripts`",
  );
  expect(run.summaries.check).toContain(
    "- docs: out of scope, because no changed path selects docs",
  );
});

test("a job that runs every spec for a shared file says which path the rules map to no smaller set", async () => {
  const run = await ciRunOf([edit("apps/web/src/ui/button.tsx")]);
  const total = specsOfThisRepository.length - 1;
  expect(run.summaries.e2e).toContain(
    `  - every spec file runs (${total} of ${total}), because the rules map no smaller set of specs to \`apps/web/src/ui/button.tsx\``,
  );
});

const hostileNames = [
  "$(touch pwned).spec.ts",
  "`touch pwned`.spec.ts",
  "a b (1).spec.ts",
  "inbox|members.spec.ts",
  ".*.spec.ts",
  "line\nbreak.spec.ts",
  "; touch pwned;.spec.ts",
];

test.concurrent.each(hostileNames)(
  "a spec file named %j is passed as one literal argument that selects only itself, and nothing in its name runs",
  async (name) => {
    const spec = `apps/web/e2e/${name}`;
    const { directory, base, head } = pullRequest([edit(spec)]);
    const calls = join(temporaryDirectory("resolay-ci-scope-calls-"), "calls");
    const exit = await cli(
      ["run", "e2e"],
      {
        ...eventEnvironment({ base, head }),
        CI_SCOPE_WHOLE: "false",
        CI_SCOPE_TEST_CALLS: calls,
      },
      directory,
    );
    expect(exit.status).toBe(0);
    const [argv = []] = readFileSync(calls, "utf8")
      .split(recordSeparator)
      .slice(0, -1)
      .map((call) => call.split("\0").slice(0, -1));
    expect(argv).toEqual([
      ...playwrightTest,
      ...chromiumProjects,
      playwrightFileFilter(spec),
    ]);
    const selected = specFilesIn(directory).filter((each) =>
      new RegExp(String(argv.at(-1)), "gi").test(join(directory, each)),
    );
    expect(selected).toEqual([spec]);
    expect(readdirSync(directory)).not.toContain("pwned");
    expect(existsSync(join(root, "pwned"))).toBe(false);
  },
);

test.concurrent.each([
  "apps/web/src/screens/$(touch pwned).tsx",
  "apps/web/src/screens/activity.tsx\nimage=false",
  "docs/`touch pwned`.md",
  "apps/web/src/screens/.*.tsx",
])(
  "a changed path named %j never widens or narrows a selection: it selects what its rule selects, in outputs that hold only true or false",
  async (path) => {
    const { directory, base, head } = pullRequest([edit(path)]);
    const run = await ciRun(eventEnvironment({ base, head }), directory);
    if (path.startsWith("docs/")) {
      expect(run.e2e).toBe("not selected");
      expect(run.gates.image).toBe(false);
    } else {
      expect(run.e2e).toBe("every spec");
      expect(run.gates.image).toBe(true);
    }
    expect(readdirSync(directory)).not.toContain("pwned");
    for (const job of jobs) {
      const changedPathLines = run.summaries[job]
        .split("\n")
        .filter((line) => line.includes("pwned") || line.includes("image="));
      for (const line of changedPathLines) {
        expect(line).toMatch(/^ *- /);
      }
    }
  },
);

test("the filter of each spec file of this repository matches that file and no other", () => {
  expect(specsOfThisRepository.length).toBeGreaterThan(30);
  for (const spec of specsOfThisRepository) {
    const filter = new RegExp(playwrightFileFilter(spec), "gi");
    expect(
      specsOfThisRepository.filter((each) => {
        filter.lastIndex = 0;
        return filter.test(join(root, each));
      }),
      spec,
    ).toEqual([spec]);
  }
});

test("a GITHUB_OUTPUT the script cannot append to fails the step", async () => {
  const { directory, base, head } = pullRequest([edit("docs/guide/x.md")]);
  const exit = await cli(
    ["decide", "e2e"],
    {
      ...eventEnvironment({ base, head }),
      GITHUB_OUTPUT: temporaryDirectory("resolay-ci-scope-output-"),
    },
    directory,
  );
  expect(exit.status).not.toBe(0);
});

test("run refuses a step the decision does not select, and a browser the matrix does not name", async () => {
  const { directory, base, head } = pullRequest([edit("docs/guide/x.md")]);
  const env = eventEnvironment({ base, head });
  const calls = join(temporaryDirectory("resolay-ci-scope-calls-"), "calls");
  const refused = await cli(
    ["run", "e2e"],
    { ...env, CI_SCOPE_WHOLE: "false", CI_SCOPE_TEST_CALLS: calls },
    directory,
  );
  expect(refused.status).toBe(1);
  expect(refused.stdout).toMatch(/^::error::The decision does not select e2e/);
  const unknownBrowser = await cli(
    ["run", "e2e-browsers"],
    {
      ...eventEnvironment({ base, head }, "push"),
      CI_SCOPE_TEST_CALLS: calls,
      CI_SCOPE_BROWSER: "chromium; touch pwned",
    },
    directory,
  );
  expect(unknownBrowser.status).toBe(1);
  expect(existsSync(calls)).toBe(false);
});

test("run exits with the exit code of the command it started", async () => {
  const { directory, base, head } = pullRequest([edit("docs/guide/x.md")]);
  const failing = temporaryDirectory("resolay-ci-scope-failing-");
  writeFileSync(join(failing, "pnpm"), "#!/bin/sh\nexit 7\n");
  chmodSync(join(failing, "pnpm"), 0o755);
  const exit = await cli(
    ["run", "tests"],
    {
      ...eventEnvironment({ base, head }),
      PATH: `${failing}:${process.env.PATH ?? ""}`,
    },
    directory,
  );
  expect(exit.status).toBe(7);
});

test.concurrent.each<[CiJob, string]>([
  ["check", '{"tests":"true","docs":"false","whole":"false"}'],
  ["e2e", '{"build":"true","e2e":"true","captures":"false","whole":"true"}'],
  ["e2e-browsers", '{"e2e-browsers":"false","whole":"false"}'],
  ["image", '{"image":"true"}'],
])("report passes for %s when its outputs are %s", async (job, outputs) => {
  expect(reportProblem(job, outputs)).toBeUndefined();
  const exit = await cli(
    ["report", job],
    { ...isolatedGit, CI_SCOPE_OUTPUTS: outputs },
    root,
  );
  expect(exit.status).toBe(0);
});

test.concurrent.each<[CiJob, string | undefined]>([
  ["image", undefined],
  ["image", ""],
  ["image", "{}"],
  ["image", "null"],
  ["image", '{"image":"True"}'],
  ["image", '{"image":"false "}'],
  ["image", '{"image":true}'],
  ["image", '{"image":""}'],
  ["image", '{"image":"true","other":"true"}'],
  ["check", '{"tests":"true","whole":"false"}'],
  ["check", '{"tests":"true","docs":"false"}'],
  ["e2e", '{"e2e":"true","captures":"true","whole":"false"}'],
  ["e2e", '{"build":"true","e2e":"true","captures":"true","whole":"every"}'],
  ["e2e-browsers", '["true"]'],
])(
  "report fails with an error annotation for %s when its outputs are %j",
  async (job, outputs) => {
    const exit = await cli(
      ["report", job],
      {
        ...isolatedGit,
        ...(outputs === undefined ? {} : { CI_SCOPE_OUTPUTS: outputs }),
      },
      root,
    );
    expect(exit.status).toBe(1);
    expect(exit.stdout).toMatch(/^::error::/);
  },
);

test.concurrent.each([
  { args: [] },
  { args: ["--bogus"] },
  { args: ["decide"] },
  { args: ["decide", "publish"] },
  { args: ["decide", "e2e", "extra"] },
  { args: ["run", "lint"] },
  { args: ["run", "image"] },
  { args: ["report"] },
])("the arguments $args are a usage error", async ({ args }) => {
  const exit = await cli(args, isolatedGit, root);
  expect(exit.status).toBe(2);
  expect(exit.stderr).toContain("Usage:");
});

test("every heavy or CI-only check except formal is gated in exactly one CI job, and the check job gates only Vitest and the docs build", () => {
  const { check, ...heavyJobs } = ciJobs;
  expect(check).toEqual({ tests: ["tests"], docs: ["docs"] });
  const owned = new Set<string>(
    Object.values(heavyJobs).flatMap((gates) => Object.values(gates).flat()),
  );
  const skippable = checkOrder.filter(
    (id) => checks[id].cost !== "fast" && id !== "formal" && id !== "build",
  );
  expect([...owned].sort()).toEqual([...skippable].sort());
  for (const id of skippable) {
    expect(
      Object.values(heavyJobs).filter((gates) =>
        Object.values(gates).some((ids: readonly string[]) => ids.includes(id)),
      ),
      id,
    ).toHaveLength(1);
  }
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

type Job = {
  name?: string;
  if?: unknown;
  needs?: string[];
  env?: Record<string, string>;
  strategy?: { matrix?: { browser?: string[] } };
  steps: Step[];
};

type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };

const ciWorkflowText = readFileSync(
  join(root, ".github/workflows/ci.yml"),
  "utf8",
);
const ciWorkflow: Workflow = parse(ciWorkflowText);

function expressionOf(condition: unknown): string {
  const text = String(condition ?? "").trim();
  return text.startsWith("${{") && text.endsWith("}}")
    ? text.slice(3, -2).trim()
    : text;
}

const stepsTheCheckJobAlwaysRuns = [
  "pnpm lint",
  "pnpm typecheck",
  ...(["openapi", "mcp-tools", "api-check", "migrations"] as const).map((id) =>
    checks[id].ciCommands.join("\n"),
  ),
];

function describeStep(step: Step): string {
  return step.name ?? step.run ?? step.uses ?? "a step";
}

function scopeProblems(workflow: Workflow): string[] {
  return jobs.flatMap((job) => {
    const steps = workflow.jobs[job]?.steps ?? [];
    const scopeAt = steps.findIndex(({ id }) => id === "scope");
    const scope = steps[scopeAt];
    if (scope === undefined) return [`${job}: no step has the id scope`];
    const problems: string[] = [];
    if (scope.run !== `node scripts/ci-scope.ts decide ${job}`) {
      problems.push(`${job}: the scope step does not decide for ${job}`);
    }
    if (
      scope.if !== undefined ||
      scope["continue-on-error"] !== undefined ||
      scope.env !== undefined
    ) {
      problems.push(
        `${job}: the scope step has an if, an env or continue-on-error`,
      );
    }
    const setUp = steps.slice(0, scopeAt);
    const [checkout, node, pnpm, install] = setUp;
    const isSetUp =
      setUp.length === 4 &&
      checkout?.uses?.startsWith("actions/checkout@") &&
      checkout.with?.["fetch-depth"] === 0 &&
      node?.uses?.startsWith("actions/setup-node@") &&
      pnpm?.run?.startsWith("npm install --global pnpm@") &&
      install?.run === "pnpm install --frozen-lockfile" &&
      setUp.every((step) => step.if === undefined);
    if (!isSetUp) {
      problems.push(
        `${job}: the steps before the scope step are not exactly the unconditional checkout of the full history, setup-node, pnpm and pnpm install --frozen-lockfile`,
      );
    }
    const gatesOfJob = Object.keys(ciJobs[job]).map(
      (gate) => `steps.scope.outputs.${gate} == 'true'`,
    );
    const later = steps.slice(scopeAt + 1);
    for (const step of later.slice(0, -1)) {
      const alwaysRuns =
        job === "check" &&
        step.if === undefined &&
        stepsTheCheckJobAlwaysRuns.includes((step.run ?? "").trim());
      if (alwaysRuns) continue;
      if (
        step.run?.includes("scripts/ci-scope.ts run ") &&
        step.env?.CI_SCOPE_WHOLE !== `\${{ steps.scope.outputs.whole }}`
      ) {
        problems.push(
          `${job}: ${describeStep(step)} does not receive the whole output of the scope step`,
        );
      }
      const condition = expressionOf(step.if);
      const conjuncts = condition.split("&&").map((part) => part.trim());
      if (
        condition.includes("||") ||
        !conjuncts.some((part) => gatesOfJob.includes(part))
      ) {
        problems.push(
          `${job}: ${describeStep(step)} is not gated by an output of the scope step`,
        );
      }
    }
    const last = later.at(-1);
    if (
      last?.run !== `node scripts/ci-scope.ts report ${job}` ||
      expressionOf(last.if) !== "!cancelled()" ||
      JSON.stringify(last.env) !==
        JSON.stringify({
          CI_SCOPE_OUTPUTS: `\${{ toJSON(steps.scope.outputs) }}`,
        })
    ) {
      problems.push(
        `${job}: the last step does not check the outputs of the scope step`,
      );
    }
    return problems;
  });
}

test("in each job of ci.yml the dependency setup comes first and unconditionally, then the scope step, then steps gated by its outputs, and the last step checks those outputs", () => {
  expect(scopeProblems(ciWorkflow)).toEqual([]);
});

test("the gate check reports a heavy step placed before the scope step, an ungated step, a gate joined with ||, a quiet scope step, a step that decides without the scope step, and a shallow checkout", () => {
  const changed = structuredClone(ciWorkflow);
  const stepsOf = (job: CiJob) => changed.jobs[job]?.steps ?? [];
  const step = (job: CiJob, run: string) => {
    const found = stepsOf(job).find((each) => each.run === run);
    if (found === undefined) throw new Error(`${job} has no step ${run}`);
    return found;
  };
  stepsOf("image").splice(
    stepsOf("image").findIndex(({ id }) => id === "scope"),
    0,
    { run: "scripts/compose-smoke.sh" },
  );
  delete step("e2e", "node scripts/ci-scope.ts run e2e").if;
  step("e2e", "pnpm build").if =
    "always() || steps.scope.outputs.build == 'true'";
  step("e2e-browsers", "node scripts/ci-scope.ts decide e2e-browsers")[
    "continue-on-error"
  ] = true;
  delete step("check", "node scripts/ci-scope.ts run tests").if;
  delete step("e2e-browsers", "node scripts/ci-scope.ts run e2e-browsers").env
    ?.CI_SCOPE_WHOLE;
  const [checkout] = stepsOf("e2e-browsers");
  if (checkout?.with !== undefined) checkout.with["fetch-depth"] = 2;
  expect(scopeProblems(changed)).toEqual([
    "check: Run every Vitest test, or on a pull request the ones its change selects is not gated by an output of the scope step",
    "e2e: pnpm build is not gated by an output of the scope step",
    "e2e: Run every spec file, or on a pull request the ones its change selects is not gated by an output of the scope step",
    "e2e-browsers: the scope step has an if, an env or continue-on-error",
    "e2e-browsers: the steps before the scope step are not exactly the unconditional checkout of the full history, setup-node, pnpm and pnpm install --frozen-lockfile",
    "e2e-browsers: Run the spec files of this browser, or on a pull request the ones its change selects does not receive the whole output of the scope step",
    "image: the steps before the scope step are not exactly the unconditional checkout of the full history, setup-node, pnpm and pnpm install --frozen-lockfile",
  ]);
});

test("the required checks keep their names: check, e2e, image, e2e (firefox) and e2e (webkit), with no job-level condition and no needs, and publish still needs all four jobs", () => {
  const { jobs: inWorkflow } = ciWorkflow;
  expect(Object.keys(inWorkflow)).toEqual([
    "check",
    "e2e",
    "e2e-browsers",
    "image",
    "publish",
  ]);
  for (const job of jobs) {
    expect(inWorkflow[job]?.if, job).toBeUndefined();
    expect(inWorkflow[job]?.needs, job).toBeUndefined();
  }
  for (const job of ["check", "e2e", "image"]) {
    expect(inWorkflow[job]?.name, job).toBeUndefined();
  }
  expect(inWorkflow["e2e-browsers"]?.name).toBe(`e2e (\${{ matrix.browser }})`);
  expect(inWorkflow["e2e-browsers"]?.strategy?.matrix?.browser).toEqual(
    browsersOfTheMatrix,
  );
  expect(inWorkflow.publish?.needs).toEqual(jobs);
});

test("the commits to compare reach the script through the environment of each deciding job, and the browser through the environment of its step", () => {
  for (const job of jobs) {
    expect(ciWorkflow.jobs[job]?.env, job).toEqual({
      CI_SCOPE_BASE_SHA: `\${{ github.event.pull_request.base.sha }}`,
      CI_SCOPE_HEAD_SHA: `\${{ github.event.pull_request.head.sha }}`,
    });
  }
  const browserRun = ciWorkflow.jobs["e2e-browsers"]?.steps.find(
    ({ run }) => run === "node scripts/ci-scope.ts run e2e-browsers",
  );
  expect(browserRun?.env).toEqual({
    CI_SCOPE_BROWSER: `\${{ matrix.browser }}`,
    CI_SCOPE_WHOLE: `\${{ steps.scope.outputs.whole }}`,
  });
});

test("no run script of ci.yml interpolates an expression other than the matrix browser, and the scope outputs appear only as == 'true' gates, as CI_SCOPE_WHOLE and as the JSON the report step checks", () => {
  const expression = /\$\{\{.*?\}\}/gs;
  const interpolated = Object.values(ciWorkflow.jobs).flatMap(({ steps }) =>
    steps.flatMap(({ run = "" }) => run.match(expression) ?? []),
  );
  expect([...new Set(interpolated)]).toEqual([`\${{ matrix.browser }}`]);
  const usesOfTheOutputs =
    ciWorkflowText.match(/steps\.scope\.outputs[^\n]*/g) ?? [];
  expect(usesOfTheOutputs.length).toBeGreaterThan(20);
  const allowed =
    /^steps\.scope\.outputs(?:\.[a-z0-9-]+ == 'true'(?: \}\})?|\.whole \}\}|\) \}\})$/;
  expect(usesOfTheOutputs.filter((use) => !allowed.test(use))).toEqual([]);
  expect(ciWorkflowText).not.toMatch(
    /github\.(?:head_ref|event\.pull_request\.(?:title|body|head\.ref|head\.label))/,
  );
  for (const { steps } of Object.values(ciWorkflow.jobs)) {
    for (const { env = {} } of steps) {
      for (const [name, value] of Object.entries(env)) {
        if (String(value).includes("steps.scope.outputs")) {
          expect(name).toBe(
            String(value).includes("outputs.whole")
              ? "CI_SCOPE_WHOLE"
              : "CI_SCOPE_OUTPUTS",
          );
        }
      }
    }
  }
});

test("every trigger of ci.yml other than pull_request, and a merge group, sets every gate of every job to true, so a push to main can never be scoped", async () => {
  const triggers = Object.keys(ciWorkflow.on);
  expect(triggers).toEqual(expect.arrayContaining(["push", "pull_request"]));
  expect(ciWorkflowText).not.toContain("pull_request_target");
  const { directory, base, head } = pullRequest([edit("docs/guide/x.md")]);
  const unscoped = [
    ...triggers.filter((trigger) => trigger !== "pull_request"),
    "merge_group",
  ];
  for (const event of unscoped) {
    const decisions = await Promise.all(
      jobs.map((job) =>
        decideJob(job, eventEnvironment({ base, head }, event), directory),
      ),
    );
    expect(decisions.map(({ output }) => output).join(""), event).toBe(
      "tests=true\ndocs=true\nwhole=true\nbuild=true\ne2e=true\ncaptures=true\nwhole=true\ne2e-browsers=true\nwhole=true\nimage=true\n",
    );
  }
});

test("every spec and source the table names exists, and every glob of the rules for the web app matches a file", () => {
  const named = [
    ...Object.values(webScreens).flatMap(({ specs }) => specs),
    ...specsOfEveryScreen,
  ];
  expect(named.filter((spec) => !specsOfThisRepository.includes(spec))).toEqual(
    [],
  );
  expect(
    specsOfThisRepository.filter((spec) => specOnEveryBrowser.test(spec)),
  ).toEqual([
    "apps/web/e2e/inbox.spec.ts",
    "apps/web/e2e/offline.spec.ts",
    "apps/web/e2e/push.spec.ts",
  ]);
  expect(
    specsOfThisRepository.filter((spec) => specOfTheCapturesProject.test(spec)),
  ).toEqual(["apps/web/e2e/captures.spec.ts"]);
  expect(screenSources.filter((path) => !existsSync(join(root, path)))).toEqual(
    [],
  );
  for (const { sources, specs } of Object.values(webScreens)) {
    expect(sources.length).toBeGreaterThan(0);
    expect(specs.length).toBeGreaterThan(0);
  }
  const webFiles = readdirSync(join(root, "apps/web/src"), {
    recursive: true,
    encoding: "utf8",
  }).map((name) => `apps/web/src/${name}`);
  for (const glob of webUnitTests) {
    expect(
      webFiles.some((path) => globPattern(glob).test(path)),
      glob,
    ).toBe(true);
  }
});

const specsOnlyBroaderRunsNeed = [
  "app-icons",
  "auth-mark",
  "captures",
  "sign-in-refusals",
].map((name) => `apps/web/e2e/${name}.spec.ts`);

function unclassifiedSpecs(specs: readonly string[]): string[] {
  const classified = new Set([
    ...Object.values(webScreens).flatMap((screen) => screen.specs),
    ...specsOfEveryScreen,
    ...specsOnlyBroaderRunsNeed,
  ]);
  return specs.filter((spec) => !classified.has(spec));
}

test("every spec file is mapped to a screen in webScreens of scripts/preflight-rules.ts, runs for every screen, or is listed here as one that no mapped screen needs", () => {
  expect(unclassifiedSpecs(specsOfThisRepository)).toEqual([]);
  const added = "apps/web/e2e/mobile/brand-new.spec.ts";
  expect(unclassifiedSpecs([...specsOfThisRepository, added])).toEqual([added]);
  const mapped = [
    ...Object.values(webScreens).flatMap(({ specs }) => specs),
    ...specsOfEveryScreen,
  ];
  expect(
    specsOnlyBroaderRunsNeed.filter(
      (spec) => !specsOfThisRepository.includes(spec) || mapped.includes(spec),
    ),
  ).toEqual([]);
});

const screensThatRunEverySpec = [
  "my-tasks.tsx",
  "not-found.tsx",
  "outcomes.tsx",
  "route-error.tsx",
  "sign-in.tsx",
];

test("every screen file is mapped to its specs in webScreens of scripts/preflight-rules.ts, or is listed here as a screen whose change runs every spec", () => {
  const screens = readdirSync(join(root, "apps/web/src/screens")).filter(
    (name) => !name.endsWith(".test.ts"),
  );
  expect(screens.length).toBeGreaterThan(20);
  expect(
    screens.filter(
      (name) =>
        !screenSources.includes(`apps/web/src/screens/${name}`) &&
        !screensThatRunEverySpec.includes(name),
    ),
  ).toEqual([]);
  expect(
    screensThatRunEverySpec.filter(
      (name) =>
        !screens.includes(name) ||
        screenSources.includes(`apps/web/src/screens/${name}`),
    ),
  ).toEqual([]);
});

function importsOfTheWebApp(): Map<string, string[]> {
  const sources = readdirSync(join(root, "apps/web/src"), {
    recursive: true,
    encoding: "utf8",
  })
    .map((name) => `apps/web/src/${name}`)
    .filter((path) => /\.(?:ts|tsx)$/.test(path));
  const importersOf = new Map<string, string[]>();
  for (const importer of sources) {
    const text = readFileSync(join(root, importer), "utf8");
    for (const [, specifier = ""] of text.matchAll(
      /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g,
    )) {
      const imported = normalize(join(dirname(importer), specifier));
      importersOf.set(imported, [
        ...(importersOf.get(imported) ?? []),
        importer,
      ]);
    }
  }
  return importersOf;
}

test("a source the table maps to screens is imported only by the router or by sources the table maps to no other screen, so a change to it cannot reach a screen the table leaves out", () => {
  const importersOf = importsOfTheWebApp();
  expect(importersOf.get("apps/web/src/api.ts")?.length).toBeGreaterThan(20);
  const isUnitTest = (path: string) =>
    webUnitTests.some((glob) => globPattern(glob).test(path));
  const screensOf = (path: string) =>
    Object.entries(webScreens)
      .filter(([, { sources }]) => sources.includes(path))
      .map(([name]) => name);
  const escapes = screenSources.flatMap((source) =>
    (importersOf.get(source) ?? [])
      .filter((importer) => !isUnitTest(importer))
      .filter((importer) => importer !== "apps/web/src/router.tsx")
      .filter(
        (importer) =>
          screensOf(importer).length === 0 ||
          !screensOf(importer).every((screen) =>
            screensOf(source).includes(screen),
          ),
      )
      .map((importer) => `${source} is imported by ${importer}`),
  );
  expect(escapes).toEqual([]);
});

test("no source of the web app imports a web unit test, so a unit test cannot change the built app", () => {
  const isUnitTest = (path: string) =>
    webUnitTests.some((glob) => globPattern(glob).test(path));
  const imported = [...importsOfTheWebApp()]
    .filter(([path]) => isUnitTest(path))
    .flatMap(([path, importers]) =>
      importers
        .filter((importer) => !isUnitTest(importer))
        .map((importer) => `${importer} imports ${path}`),
    );
  expect(imported).toEqual([]);
});

test("the rules name the Playwright projects and their spec files as playwright.config.ts and the e2e script do", () => {
  const config = readFileSync(
    join(root, "apps/web/playwright.config.ts"),
    "utf8",
  );
  const named = (specs: readonly string[]) =>
    specs
      .map((spec) =>
        spec.slice("apps/web/e2e/".length).replace(/\.spec\.ts$/, ""),
      )
      .join("|");
  expect(config).toContain(`const onEveryBrowser = ${specOnEveryBrowser};`);
  expect(config).toContain(
    `const acceptance = /(${named(specsOfEveryScreen)})\\.spec\\.ts$/;`,
  );
  expect(config).toContain(`const captures = ${specOfTheCapturesProject};`);
  const webPackage = JSON.parse(
    readFileSync(join(root, "apps/web/package.json"), "utf8"),
  );
  expect(webPackage.scripts.e2e).toBe(
    `playwright test ${e2eProjects
      .map((project) =>
        project.includes(" ")
          ? `--project="${project}"`
          : `--project=${project}`,
      )
      .join(" ")}`,
  );
  expect(webPackage.scripts.captures).toBe(
    "playwright test --project=captures",
  );
  expect(webPackage.devDependencies["@playwright/test"]).toBe("1.65.2");
});

function readByPlaywright(argv: readonly string[]) {
  const fromTheWebApp = createRequire(join(root, "apps/web/package.json"));
  const fromPlaywrightTest = createRequire(
    fromTheWebApp.resolve("@playwright/test/package.json"),
  );
  const { program } = createRequire(import.meta.url)(
    join(
      dirname(fromPlaywrightTest.resolve("playwright/package.json")),
      "lib/program.js",
    ),
  );
  const command = program.commands.find(
    (each: { name(): string }) => each.name() === "test",
  );
  let read: { projects: string[]; filters: string[] } | undefined;
  command.action((filters: string[], options: { project: string[] }) => {
    read = { projects: options.project, filters };
  });
  program.parse(argv.slice(argv.indexOf("playwright") + 1), { from: "user" });
  return read;
}

test("the command line parser of the installed Playwright reads the scoped commands as their projects followed by file filters, never a filter as a project", async () => {
  const { directory, base, head } = pullRequest([
    edit("apps/web/src/screens/notifications.tsx"),
  ]);
  const env = {
    ...eventEnvironment({ base, head }),
    CI_SCOPE_WHOLE: "false",
  };
  const [chromium, onFirefox] = await Promise.all([
    launchedBy("e2e", env, directory),
    launchedBy("e2e-browsers", env, directory),
  ]);
  const filter = expect.stringMatching(/^\(\^\|\/\)e2e\/.+\\\.spec\\\.ts\$$/);
  const only = (launched: Launched) =>
    launched === "not selected" ? [] : (launched[0] ?? []);
  expect(readByPlaywright(only(chromium))).toEqual({
    projects: e2eProjects,
    filters: Array.from({ length: 9 }, () => filter),
  });
  expect(readByPlaywright(only(onFirefox))).toEqual({
    projects: ["firefox"],
    filters: [filter, filter],
  });
});

const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\0")
  .filter((path) => path !== "");
const tracked = new Set(trackedFiles);
const trackedUnder = (directory: string) =>
  trackedFiles.filter((path) => path.startsWith(`${directory}/`));

const sourcesOfPackage: Record<string, string> = {
  "@resolay/schema": "packages/schema/src",
  "@resolay/sdk": "packages/sdk/src",
  "@resolay/mcp": "packages/mcp/src",
  "@resolay/cli": "packages/cli/src",
  "@resolay/server": "apps/server/src",
  "@resolay/web": "apps/web/src",
};
const tableOfRules = "scripts/preflight-rules.ts";
const typeScript = /\.(?:ts|tsx|mts)$/;
const testCode = /\.test\.ts$|^scripts\/|\/test\/|^apps\/web\/scripts\//;
const pathInTheRepository =
  /(?:apps\/(?:server|web)|packages\/(?:schema|sdk|mcp|cli)|scripts|docs|formal|docker|\.github)(?:\/[\w.@-]+)+/g;
const fileBesideTheCode =
  /new URL\(\s*["'](\.[^"']*)["']\s*,\s*import\.meta\.url/g;
const listsFiles =
  /ls-files|\b(?:readdir|opendir|glob)(?:Sync)?\(|import\.meta\.glob/;

const texts = new Map<string, string>();
function textOf(file: string): string {
  const known = texts.get(file);
  if (known !== undefined) return known;
  const text = readFileSync(join(root, file), "utf8");
  texts.set(file, text);
  return text;
}

const filesWithAnImportTheScanCannotFollow = new Set<string>();

function importedBy(file: string): string[] {
  return [
    ...textOf(file).matchAll(
      /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g,
    ),
  ].flatMap(([, specifier = ""]) => {
    if (specifier.startsWith(".")) {
      const target = normalize(
        join(dirname(file), specifier.replace(/\?.*$/, "")),
      );
      const withoutJs = target.replace(/\.m?js$/, "");
      const [resolved] = [
        target,
        ...["", ".ts", ".tsx", ".mts", "/index.ts", "/index.tsx"].map(
          (ending) => `${withoutJs}${ending}`,
        ),
      ].filter((candidate) => tracked.has(candidate));
      if (resolved === undefined) {
        filesWithAnImportTheScanCannotFollow.add(file);
        return [];
      }
      return [resolved];
    }
    const sources = Object.entries(sourcesOfPackage).find(
      ([name]) => specifier === name || specifier.startsWith(`${name}/`),
    )?.[1];
    return sources === undefined
      ? []
      : trackedUnder(sources).filter((path) => typeScript.test(path));
  });
}

function namedIn(file: string): string[] {
  const text = textOf(file);
  const named = [...text.matchAll(pathInTheRepository)].map(([path]) => path);
  const beside = [...text.matchAll(fileBesideTheCode)]
    .map(([, relative = ""]) => normalize(join(dirname(file), relative)))
    .filter((path) => tracked.has(path));
  return [
    ...beside,
    ...named.flatMap((path) =>
      tracked.has(path) ? [path] : trackedUnder(path),
    ),
  ];
}

type Listing = { contents?: string[]; names?: string[] };

const everyPath = ["**"];
const nothingInTheRepository: Listing = {};

const whatAFileThatListsFilesReads: Record<string, Listing> = {
  "apps/web/scripts/capture-folder.test.ts": nothingInTheRepository,
  "apps/web/scripts/capture-folder.ts": nothingInTheRepository,
  "apps/web/scripts/failure-artifacts.ts": nothingInTheRepository,
  "apps/web/scripts/team-labels.test.ts": { contents: ["apps/web/src/**"] },
  "scripts/check-comments.ts": { names: everyPath },
  "scripts/ci-scope.test.ts": {
    contents: ["apps/**", "packages/**", "scripts/**", ".github/**"],
    names: everyPath,
  },
  "scripts/docs-deploy.test.ts": {
    contents: ["docs/.vitepress/**", "docs/wrangler.jsonc", ".github/**"],
    names: ["docs/**", "apps/*/package.json", "packages/*/package.json"],
  },
  "scripts/formal.ts": { contents: ["formal/**"] },
  "scripts/markdown-links.test.ts": {
    contents: ["**/*.md"],
    names: everyPath,
  },
  "scripts/preflight-rules.ts": {
    contents: [".github/workflows/formal.yml"],
    names: ["apps/web/e2e/**"],
  },
  "scripts/preflight.test.ts": {
    contents: [".github/**"],
    names: everyPath,
  },
  "scripts/preflight.ts": { names: everyPath },
  "scripts/set-version.ts": { contents: ["**/package.json"] },
};

function readsOf(test: string): { files: Set<string>; listedBy: string[] } {
  const files = new Set<string>();
  const followed = new Set<string>();
  const waiting = [test];
  const listedBy: string[] = [];
  for (let file = waiting.pop(); file !== undefined; file = waiting.pop()) {
    if (followed.has(file)) continue;
    followed.add(file);
    files.add(file);
    if (!typeScript.test(file)) continue;
    waiting.push(...importedBy(file));
    if (filesWithAnImportTheScanCannotFollow.has(file)) listedBy.push(file);
    if (!testCode.test(file)) continue;
    if (listsFiles.test(textOf(file))) listedBy.push(file);
    if (file === tableOfRules) continue;
    for (const named of namedIn(file)) files.add(named);
  }
  return { files, listedBy };
}

const matching = (globs: readonly string[] = []) =>
  trackedFiles.filter((path) =>
    globs.some((glob) => globPattern(glob).test(path)),
  );

test("a change to any file that a test imports, names by its path or lists runs that test in CI: its whole Vitest project, or the test as a pinned file", () => {
  const formalPaths = readFormalPaths(root);
  const plans = new Map<string, ReturnType<typeof plan>>();
  const runsFor = (
    path: string,
    kind: "modified" | "deleted",
    test: string,
    project: string,
  ) => {
    const key = `${kind} ${path}`;
    const selection =
      plans.get(key) ??
      plan([{ path, kind }], formalPaths, specsOfThisRepository);
    plans.set(key, selection);
    return (
      selection.everything.length > 0 ||
      selection.projectTests.projects.some((each) => each === project) ||
      selection.projectTests.pinned.includes(test)
    );
  };
  const tests = trackedFiles.filter((path) => path.endsWith(".test.ts"));
  expect(tests.length).toBeGreaterThan(150);
  const problems = new Set<string>();
  const filesThatList = new Set<string>();
  for (const each of tests) {
    const project = projectOf(each);
    if (project === undefined) {
      problems.add(`${each} belongs to no Vitest project the rules know`);
      continue;
    }
    const reads = readsOf(each);
    const contents = new Set(reads.files);
    const names = new Set<string>();
    for (const lister of reads.listedBy) {
      filesThatList.add(lister);
      const listing = whatAFileThatListsFilesReads[lister];
      if (listing === undefined) {
        problems.add(
          `${lister} lists files or imports a path the scan cannot follow: say what it reads in whatAFileThatListsFilesReads`,
        );
      }
      for (const path of matching(listing?.contents)) contents.add(path);
      for (const path of matching(listing?.names)) names.add(path);
    }
    const unmet = [
      ...[...contents].flatMap((file) =>
        (["modified", "deleted"] as const)
          .filter((kind) => !runsFor(file, kind, each, project))
          .map((kind) => `${kind} ${file}`),
      ),
      ...[...names]
        .filter((file) => !runsFor(file, "deleted", each, project))
        .map((file) => `deleted ${file}`),
    ];
    for (const change of unmet) {
      const [kind, file = ""] = change.split(" ");
      problems.add(
        `${each} does not run for a ${kind} ${file.split("/").slice(0, 3).join("/")}`,
      );
    }
  }
  for (const declared of Object.keys(whatAFileThatListsFilesReads)) {
    if (!filesThatList.has(declared)) {
      problems.add(`${declared} is declared to list files and does not`);
    }
  }
  expect([...problems].sort()).toEqual([]);
});
