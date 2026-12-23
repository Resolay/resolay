import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  changesOf,
  commandsFor,
  gitIn,
  nameStatusRecords,
  playwrightFilters,
  plural,
  shortList,
  vitest,
} from "./preflight.ts";
import {
  browserRun,
  type CheckId,
  checks,
  e2eProjects,
  type Plan,
  type Project,
  plan,
  planForUnknownChange,
  playwrightTest,
  projectOf,
  readFormalPaths,
  runsIn,
  specFilesIn,
  specsThatRun,
} from "./preflight-rules.ts";

export const ciJobs = {
  check: { tests: ["tests"], docs: ["docs"] },
  e2e: { build: ["e2e", "captures"], e2e: ["e2e"], captures: ["captures"] },
  "e2e-browsers": { "e2e-browsers": ["e2e-browsers"] },
  image: { image: ["image", "compose-smoke", "agent-e2e", "agent-outage"] },
} as const satisfies Record<string, Record<string, readonly CheckId[]>>;

export type CiJob = keyof typeof ciJobs;

const jobs = Object.keys(ciJobs) as CiJob[];

function gatesOf(job: CiJob): [string, readonly CheckId[]][] {
  return Object.entries(ciJobs[job]);
}

export const stepsThatRunFromNode = [
  "tests",
  "e2e",
  "captures",
  "e2e-browsers",
] as const satisfies readonly CheckId[];

type StepFromNode = (typeof stepsThatRunFromNode)[number];

const stepsThatNarrow: Partial<Record<CiJob, StepFromNode>> = {
  check: "tests",
  e2e: "e2e",
  "e2e-browsers": "e2e-browsers",
};

export const browsersOfTheMatrix = ["firefox", "webkit"];

const usage = `Usage: node scripts/ci-scope.ts decide <job>
       node scripts/ci-scope.ts run <step>
       node scripts/ci-scope.ts report <job>

Decides what a pull request runs in CI, with the rules of pnpm preflight.
It compares the merge base of CI_SCOPE_BASE_SHA and CI_SCOPE_HEAD_SHA with
CI_SCOPE_HEAD_SHA. Any event other than pull_request, and any change it
cannot read or classify, runs everything.

decide prints the decision for <job>, appends it to GITHUB_STEP_SUMMARY, and
appends <gate>=true or <gate>=false for each gate of the job to GITHUB_OUTPUT.
A job that can run some of its tests or specs also gets whole=true when it
runs all of them, and whole=false otherwise.

run starts <step> without a shell. It runs every test or spec unless
CI_SCOPE_WHOLE, the whole output of the decide step, is false. Then it reads
the change again and runs what the decision selects, or everything when that
read fails. CI_SCOPE_BROWSER names the browser of e2e-browsers.

report fails unless CI_SCOPE_OUTPUTS, the JSON of the decide step's outputs,
holds exactly true or false for every output of <job>.

Jobs: ${jobs.join(", ")}
Steps: ${stepsThatRunFromNode.join(", ")}

Exit codes: 0 done, 1 a step failed or the outputs are not a decision,
2 usage error.
`;

export type Decision = {
  compared: string;
  everythingBecause: string | undefined;
  selection: Plan;
  specsInRepository: string[];
};

const commitSha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const classifiedStatus = /^(?:[AMD]|[RC]\d*)$/;

function code(text: string): string {
  const inert = text.replace(
    /[\p{Cc}\p{Zl}\p{Zp}`]/gu,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return inert === "" ? "an empty value" : `\`${inert}\``;
}

function codeList(items: readonly string[], shown: number): string {
  return shortList(items.map(code), shown);
}

const nothingCompared = "No commits were compared.";

function everythingRuns(
  compared: string,
  because: string,
  specsInRepository: string[],
): Decision {
  return {
    compared,
    everythingBecause: because,
    selection: planForUnknownChange(because),
    specsInRepository,
  };
}

function readDecision(root: string, env: NodeJS.ProcessEnv): Decision {
  const specsInRepository = specFilesIn(root);
  const everything = (compared: string, because: string) =>
    everythingRuns(compared, because, specsInRepository);
  const event = env.GITHUB_EVENT_NAME ?? "";
  if (event !== "pull_request") {
    return everything(
      nothingCompared,
      `the event is ${code(event)}, and only pull_request is scoped`,
    );
  }
  const base = env.CI_SCOPE_BASE_SHA ?? "";
  const head = env.CI_SCOPE_HEAD_SHA ?? "";
  const given = [
    ["CI_SCOPE_BASE_SHA", base],
    ["CI_SCOPE_HEAD_SHA", head],
  ] as const;
  const git = gitIn(root, env);
  const failure = (result: ReturnType<typeof git>) =>
    result.error?.message ?? result.stderr.trim();
  for (const [name, sha] of given) {
    if (!commitSha.test(sha)) {
      return everything(
        nothingCompared,
        `${name} is ${code(sha)}, not a full commit SHA`,
      );
    }
  }
  for (const [name, sha] of given) {
    const commit = git("rev-parse", "--verify", "--quiet", `${sha}^{commit}`);
    if (commit.status !== 0) {
      return everything(
        nothingCompared,
        `${name} ${code(sha)} does not resolve to a commit in this clone`,
      );
    }
  }
  const found = git("merge-base", base, head);
  const mergeBase = found.stdout.trim();
  if (found.status !== 0 || !commitSha.test(mergeBase)) {
    return everything(
      nothingCompared,
      `git merge-base found no merge base of ${code(base)} and ${code(head)}: ${code(failure(found))}`,
    );
  }
  const compared = `Compared merge base ${code(mergeBase)} with head ${code(head)}.`;
  const diff = git("diff", "--name-status", "-M", "-z", mergeBase, head);
  if (diff.status !== 0) {
    return everything(compared, `git diff failed: ${code(failure(diff))}`);
  }
  const records = nameStatusRecords(diff.stdout);
  if (records.length === 0) {
    return everything(compared, "the diff names no changed path");
  }
  const unclassified = records.find(
    ({ status }) => !classifiedStatus.test(status),
  );
  if (unclassified !== undefined) {
    return everything(
      compared,
      `git reports status ${code(unclassified.status)} for ${codeList(unclassified.paths, 2)}, which the rules do not classify`,
    );
  }
  if (records.some(({ paths }) => paths.includes(""))) {
    return everything(compared, "git reports a change without a path");
  }
  const formalPaths = readFormalPaths(root);
  if ("unreadable" in formalPaths) {
    return everything(
      compared,
      `the rules are incomplete: ${code(formalPaths.unreadable)}`,
    );
  }
  const selection = plan(changesOf(records), formalPaths, specsInRepository);
  return {
    compared,
    everythingBecause:
      selection.everything.length === 0
        ? undefined
        : `the rules select every check for ${codeList(selection.everything, 5)}`,
    selection,
    specsInRepository,
  };
}

export function decide(root: string, env: NodeJS.ProcessEnv): Decision {
  try {
    return readDecision(root, env);
  } catch (error) {
    return everythingRuns(
      nothingCompared,
      `the decision failed: ${code(error instanceof Error ? error.message : String(error))}`,
      specFilesWhenReadable(root),
    );
  }
}

function specFilesWhenReadable(root: string): string[] {
  try {
    return specFilesIn(root);
  } catch {
    return [];
  }
}

export function gates(job: CiJob, { selection }: Decision) {
  return Object.fromEntries(
    gatesOf(job).map(([gate, ids]) => [
      gate,
      ids.some((id) => selection.checks.has(id)),
    ]),
  );
}

function outputsOf(
  job: CiJob,
  decision: Decision,
  exists: Exists,
): Record<string, boolean> {
  const step = stepsThatNarrow[job];
  return {
    ...gates(job, decision),
    ...(step === undefined ? {} : { whole: runsWhole(step, decision, exists) }),
  };
}

function runsWhole(
  step: StepFromNode,
  { selection }: Decision,
  exists: Exists,
): boolean {
  if (!selection.checks.has(step)) return false;
  return step === "tests"
    ? vitestRun(selection, exists) === "every test"
    : "whole" in selection.specs;
}

const pathsShown = 5;

function specLines(
  id: "e2e" | "e2e-browsers",
  { selection, specsInRepository, everythingBecause }: Decision,
): string[] {
  const total = specsThatRun(id, specsInRepository).length;
  if ("whole" in selection.specs) {
    const every = `  - every spec file runs (${total} of ${total})`;
    return [
      everythingBecause === undefined
        ? `${every}, because the rules map no smaller set of specs to ${codeList(selection.specs.whole, pathsShown)}`
        : every,
    ];
  }
  const why = selection.specs.specs;
  const specs = [...why.keys()].filter((spec) => runsIn(id, spec));
  return [
    `  - ${specs.length} of ${total} spec files run`,
    ...specs.map(
      (spec) =>
        `    - ${code(spec)}, selected by ${codeList(why.get(spec) ?? [], pathsShown)}`,
    ),
  ];
}

type Exists = (path: string) => boolean;

type VitestRun =
  | "every test"
  | {
      projects: Project[];
      pinnedOutsideThem: string[];
      pinnedButMissing: string[];
    };

export function vitestRun(
  { everything, projectTests }: Plan,
  exists: Exists,
): VitestRun {
  const { projects } = projectTests;
  const pinnedOutsideThem = projectTests.pinned.filter((file) => {
    const project = projectOf(file);
    return exists(file) && !(project && projects.includes(project));
  });
  const narrows =
    everything.length === 0 &&
    projects.length + pinnedOutsideThem.length > 0 &&
    pinnedOutsideThem.every((file) => projectOf(file) !== undefined);
  return narrows
    ? {
        projects,
        pinnedOutsideThem,
        pinnedButMissing: projectTests.pinned.filter((file) => !exists(file)),
      }
    : "every test";
}

const inProject = (project: string) => `--project=${project}`;

function vitestCommands(run: VitestRun): string[][] {
  if (run === "every test") return checks.tests.local;
  const { projects, pinnedOutsideThem } = run;
  const projectsOfPinned = [
    ...new Set(pinnedOutsideThem.flatMap((file) => projectOf(file) ?? [])),
  ];
  return [
    ...(projects.length === 0
      ? []
      : [vitest("run", ...projects.map(inProject))]),
    ...(pinnedOutsideThem.length === 0
      ? []
      : [
          vitest(
            "run",
            ...projectsOfPinned.map(inProject),
            ...pinnedOutsideThem,
          ),
        ]),
  ];
}

function testLines({ selection }: Decision, exists: Exists): string[] {
  const run = vitestRun(selection, exists);
  if (run === "every test") return ["  - every Vitest test runs"];
  return [
    ...(run.projects.length === 0
      ? []
      : [
          `  - every test of ${plural(run.projects.length, "Vitest project")}: ${run.projects.map(code).join(", ")}`,
        ]),
    ...(run.pinnedOutsideThem.length === 0
      ? []
      : [
          `  - ${plural(run.pinnedOutsideThem.length, "test file")} outside them: ${run.pinnedOutsideThem.map(code).join(", ")}`,
        ]),
    ...(run.pinnedButMissing.length === 0
      ? []
      : [
          `  - not run, because the checkout does not hold ${plural(run.pinnedButMissing.length, "test file")} that the rules pin: ${run.pinnedButMissing.map(code).join(", ")}`,
        ]),
  ];
}

function renderDecision(
  job: CiJob,
  decision: Decision,
  exists: Exists,
): string {
  const { selection } = decision;
  const decided = gates(job, decision);
  const running = Object.values(decided).filter(Boolean).length;
  const lines = [
    `### CI scope of ${job}`,
    "",
    decision.compared,
    "",
    decision.everythingBecause === undefined
      ? `A selection runs: ${running} of ${plural(gatesOf(job).length, "gated step group")} of this job.`
      : `Everything runs, because ${decision.everythingBecause}.`,
    "",
  ];
  for (const [gate, ids] of gatesOf(job)) {
    const selected = ids.filter((id) => selection.checks.has(id));
    if (selected.length === 0) {
      lines.push(
        `- ${gate}: out of scope, because no changed path selects ${ids.join(", ")}`,
      );
      continue;
    }
    const why = [
      ...new Set(selected.flatMap((id) => selection.checks.get(id) ?? [])),
    ];
    lines.push(
      `- ${gate}: runs ${selected.join(", ")}, selected by ${decision.everythingBecause === undefined ? codeList(why, pathsShown) : "everything"}`,
    );
    if (gate === "tests") lines.push(...testLines(decision, exists));
    if (gate === "e2e" || gate === "e2e-browsers") {
      lines.push(...specLines(gate, decision));
    }
  }
  return `${lines.join("\n")}\n`;
}

function outputLines(job: CiJob, decision: Decision, exists: Exists): string {
  return Object.entries(outputsOf(job, decision, exists))
    .map(([name, value]) => `${name}=${value}\n`)
    .join("");
}

function decisionOfTheRun(root: string, env: NodeJS.ProcessEnv): Decision {
  const whole = env.CI_SCOPE_WHOLE ?? "";
  return whole === "false"
    ? decide(root, env)
    : everythingRuns(
        nothingCompared,
        whole === "true"
          ? "the scope step decided so"
          : `CI_SCOPE_WHOLE is ${code(whole)}, not true or false`,
        [],
      );
}

function commandsOfStep(
  step: StepFromNode,
  { selection }: Decision,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): string[][] | { error: string } {
  if (!selection.checks.has(step)) {
    return {
      error: `The decision does not select ${step}, so its gate must have kept this step from running.`,
    };
  }
  if (step === "tests") return vitestCommands(vitestRun(selection, exists));
  if (step === "captures") return commandsFor(step, selection, exists);
  const filters = playwrightFilters(step, selection);
  if (step === "e2e") {
    return filters.length === 0
      ? [["pnpm", "e2e"]]
      : [
          [
            ...playwrightTest,
            ...e2eProjects.map((project) => `--project=${project}`),
            ...filters,
          ],
        ];
  }
  const browser = env.CI_SCOPE_BROWSER ?? "";
  if (!browsersOfTheMatrix.includes(browser)) {
    return {
      error: `CI_SCOPE_BROWSER is ${code(browser)}, not one of ${browsersOfTheMatrix.join(", ")}.`,
    };
  }
  return [[...browserRun(browser), ...filters]];
}

function start(argv: readonly string[]): Promise<number> {
  const [command = "", ...args] = argv;
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", shell: false });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    const done = (exitCode: number) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      resolve(exitCode);
    };
    child.on("error", (error) => {
      process.stdout.write(
        `${code(command)} did not start: ${error.message}\n`,
      );
      done(1);
    });
    child.on("close", (exitCode) => done(exitCode ?? 1));
  });
}

async function run(step: StepFromNode, root: string): Promise<number> {
  const decision = decisionOfTheRun(root, process.env);
  const commands = commandsOfStep(step, decision, process.env, (path) =>
    existsSync(join(root, path)),
  );
  if ("error" in commands) {
    process.stdout.write(`::error::${commands.error}\n`);
    return 1;
  }
  if (decision.everythingBecause !== undefined) {
    process.stdout.write(
      `This step runs in full, because ${decision.everythingBecause}.\n`,
    );
  }
  for (const argv of commands) {
    process.stdout.write(`Running ${argv.map(code).join(" ")}\n`);
    const exitCode = await start(argv);
    if (exitCode !== 0) return exitCode;
  }
  return 0;
}

export function reportProblem(job: CiJob, outputs: string): string | undefined {
  let decided: unknown;
  try {
    decided = JSON.parse(outputs);
  } catch {
    return `CI_SCOPE_OUTPUTS is not JSON: ${code(outputs)}`;
  }
  if (
    typeof decided !== "object" ||
    decided === null ||
    Array.isArray(decided)
  ) {
    return `CI_SCOPE_OUTPUTS is not an object: ${code(outputs)}`;
  }
  const expected = [
    ...gatesOf(job).map(([gate]) => gate),
    ...(stepsThatNarrow[job] === undefined ? [] : ["whole"]),
  ];
  const names = Object.keys(decided);
  const values: Record<string, unknown> = { ...decided };
  const wellFormed =
    names.length === expected.length &&
    expected.every(
      (name) => values[name] === "true" || values[name] === "false",
    );
  return wellFormed
    ? undefined
    : `The scope step of ${job} must set exactly ${expected.join(", ")} to true or false, and it set ${code(outputs)}`;
}

function report(job: CiJob, env: NodeJS.ProcessEnv): 0 | 1 {
  const outputs = env.CI_SCOPE_OUTPUTS ?? "";
  const problem = reportProblem(job, outputs);
  if (problem !== undefined) {
    process.stdout.write(`::error::${problem}\n`);
    return 1;
  }
  process.stdout.write(`The scope step of ${job} decided ${code(outputs)}.\n`);
  return 0;
}

type Command =
  | { command: "decide" | "report"; job: CiJob }
  | { command: "run"; step: StepFromNode };

function parseArguments(argv: readonly string[]): Command | { error: string } {
  const [command, target, ...rest] = argv;
  const isJob = (name: string | undefined): name is CiJob =>
    jobs.some((job) => job === name);
  const isStep = (name: string | undefined): name is StepFromNode =>
    stepsThatRunFromNode.some((step) => step === name);
  if (rest.length === 0) {
    if ((command === "decide" || command === "report") && isJob(target)) {
      return { command, job: target };
    }
    if (command === "run" && isStep(target)) return { command, step: target };
  }
  return { error: `Unknown arguments: ${argv.join(" ")}` };
}

async function main(): Promise<void> {
  const parsed = parseArguments(process.argv.slice(2));
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.command === "report") {
    process.exitCode = report(parsed.job, process.env);
    return;
  }
  const root = process.cwd();
  if (parsed.command === "run") {
    process.exitCode = await run(parsed.step, root);
    return;
  }
  const decision = decide(root, process.env);
  const exists: Exists = (path) => existsSync(join(root, path));
  const rendered = renderDecision(parsed.job, decision, exists);
  process.stdout.write(rendered);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary !== "") {
    appendFileSync(summary, rendered);
  }
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined && output !== "") {
    appendFileSync(output, outputLines(parsed.job, decision, exists));
  }
}

if (import.meta.main) await main();
