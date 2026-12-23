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
} from "./preflight.ts";
import {
  type CheckId,
  e2eProjects,
  type Plan,
  plan,
  planForUnknownChange,
  readFormalPaths,
  specFilesIn,
  specsOf,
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

run decides again and starts <step> without a shell: every test or spec, or
the ones the decision selects. CI_SCOPE_BROWSER names the browser of
e2e-browsers.

report fails unless CI_SCOPE_OUTPUTS, the JSON of the decide step's outputs,
holds exactly true or false for every gate of <job>.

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
  const listed = items.slice(0, shown).map(code).join(", ");
  return items.length <= shown
    ? listed
    : `${listed} +${items.length - shown} more`;
}

function readDecision(root: string, env: NodeJS.ProcessEnv): Decision {
  const specsInRepository = specFilesIn(root);
  const everything = (compared: string, because: string): Decision => ({
    compared,
    everythingBecause: because,
    selection: planForUnknownChange(because),
    specsInRepository,
  });
  const event = env.GITHUB_EVENT_NAME ?? "";
  if (event !== "pull_request") {
    return everything(
      "No commits were compared.",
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
        "No commits were compared.",
        `${name} is ${code(sha)}, not a full commit SHA`,
      );
    }
  }
  for (const [name, sha] of given) {
    const commit = git("rev-parse", "--verify", "--quiet", `${sha}^{commit}`);
    if (commit.status !== 0) {
      return everything(
        "No commits were compared.",
        `${name} ${code(sha)} does not resolve to a commit in this clone`,
      );
    }
  }
  const found = git("merge-base", base, head);
  const mergeBase = found.stdout.trim();
  if (found.status !== 0 || !commitSha.test(mergeBase)) {
    return everything(
      "No commits were compared.",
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
    const because = `the decision failed: ${code(error instanceof Error ? error.message : String(error))}`;
    return {
      compared: "No commits were compared.",
      everythingBecause: because,
      selection: planForUnknownChange(because),
      specsInRepository: [],
    };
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

const pathsShown = 5;

function specLines(
  id: "e2e" | "e2e-browsers",
  { selection, specsInRepository, everythingBecause }: Decision,
): string[] {
  const total = specsThatRun(id, specsInRepository).length;
  const specs = specsOf(id, selection);
  if (specs === "every spec" || !("specs" in selection.specs)) {
    const whole = "whole" in selection.specs ? selection.specs.whole : [];
    const every = `  - every spec file runs (${total} of ${total})`;
    return [
      everythingBecause === undefined
        ? `${every}, because the rules map no smaller set of specs to ${codeList(whole, pathsShown)}`
        : every,
    ];
  }
  const why = selection.specs.specs;
  return [
    `  - ${specs.length} of ${total} spec files run`,
    ...specs.map(
      (spec) =>
        `    - ${code(spec)}, selected by ${codeList(why.get(spec) ?? [], pathsShown)}`,
    ),
  ];
}

function testLines({ selection }: Decision): string[] {
  const { projects, related } = selection.tests;
  if (selection.everything.length > 0) return ["  - every Vitest test runs"];
  return [
    ...(projects.length === 0
      ? []
      : [
          `  - every test of ${plural(projects.length, "project")}: ${projects.map(code).join(", ")}`,
        ]),
    ...(related.length === 0
      ? []
      : [
          `  - the tests related to ${plural(related.length, "file")}: ${codeList(related, related.length)}`,
        ]),
  ];
}

export function renderDecision(job: CiJob, decision: Decision): string {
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
    if (gate === "tests") lines.push(...testLines(decision));
    if (gate === "e2e" || gate === "e2e-browsers") {
      lines.push(...specLines(gate, decision));
    }
  }
  return `${lines.join("\n")}\n`;
}

function outputLines(job: CiJob, decision: Decision): string {
  return Object.entries(gates(job, decision))
    .map(([gate, runs]) => `${gate}=${runs}\n`)
    .join("");
}

const playwrightTest = [
  "pnpm",
  "--filter",
  "@resolay/web",
  "exec",
  "playwright",
  "test",
];

export function commandsOfStep(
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
  if (step === "tests") return commandsFor("tests", selection, exists);
  if (step === "captures") {
    return [["pnpm", "--filter", "@resolay/web", "captures"]];
  }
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
  return [[...playwrightTest, "--project", browser, ...filters]];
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
  const commands = commandsOfStep(
    step,
    decide(root, process.env),
    process.env,
    (path) => existsSync(join(root, path)),
  );
  if ("error" in commands) {
    process.stdout.write(`::error::${commands.error}\n`);
    return 1;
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
  const expected = gatesOf(job).map(([gate]) => gate);
  const names = Object.keys(decided);
  const values: Record<string, unknown> = { ...decided };
  const wellFormed =
    names.length === expected.length &&
    expected.every(
      (gate) => values[gate] === "true" || values[gate] === "false",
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
  const rendered = renderDecision(parsed.job, decision);
  process.stdout.write(rendered);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary !== "") {
    appendFileSync(summary, rendered);
  }
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined && output !== "") {
    appendFileSync(output, outputLines(parsed.job, decision));
  }
}

if (import.meta.main) await main();
