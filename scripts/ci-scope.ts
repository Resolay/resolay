import { appendFileSync } from "node:fs";
import {
  changesOf,
  gitIn,
  type NameStatusRecord,
  nameStatusRecords,
  plural,
  shortList,
} from "./preflight.ts";
import {
  type CheckId,
  type FormalPaths,
  plan,
  readFormalPaths,
} from "./preflight-rules.ts";

export const ciJobs = {
  e2e: ["build", "e2e", "captures"],
  "e2e-browsers": ["e2e-browsers"],
  image: ["image", "compose-smoke", "agent-e2e", "agent-outage"],
} as const satisfies Record<string, readonly CheckId[]>;

export type CiJob = keyof typeof ciJobs;

export type JobScope = { runs: boolean; reason: string };

export type Scope = Record<CiJob, JobScope>;

export type Decision = { compared: string; scope: Scope };

const jobs = Object.keys(ciJobs) as CiJob[];

const usage = `Usage: node scripts/ci-scope.ts [--base <ref>]
       node scripts/ci-scope.ts report

Decides which heavy CI jobs a pull request runs, with the rules of pnpm preflight.
Without --base it compares the merge commit that CI checks out for a pull_request
event with its first parent. Any other event, or a checkout it cannot read, runs
every job. With --base it compares the commits on HEAD since the merge base with
<ref>. When GITHUB_OUTPUT is set, it appends <job>=true or <job>=false and
<job>-reason for each job.

report prints why a job's heavy steps did not run when CI_SCOPE_RUNS is false,
and fails for any other value.

Jobs: ${jobs.join(", ")}

Exit codes: 0 decided or reported, 1 no decision to report or an error,
2 usage error.
`;

function scopeOf(decide: (job: CiJob) => JobScope): Scope {
  return {
    e2e: decide("e2e"),
    "e2e-browsers": decide("e2e-browsers"),
    image: decide("image"),
  };
}

function everyJob(reason: string): Scope {
  return scopeOf(() => ({ runs: true, reason }));
}

const classifiedStatus = /^(?:[AMD]|[RC]\d*)$/;

export function decideScope(
  records: readonly NameStatusRecord[],
  formalPaths: FormalPaths,
): Scope {
  if (records.length === 0) {
    return everyJob("the diff names no changed path");
  }
  const unclassified = records.find(
    ({ status }) => !classifiedStatus.test(status),
  );
  if (unclassified !== undefined) {
    return everyJob(
      `git reports status ${unclassified.status} for ${unclassified.paths.join(" and ")}, which the rules do not classify`,
    );
  }
  if (records.some(({ paths }) => paths.includes(""))) {
    return everyJob("git reports a change without a path");
  }
  if ("unreadable" in formalPaths) {
    return everyJob(`the rules are incomplete: ${formalPaths.unreadable}`);
  }
  const changes = changesOf(records);
  const selection = plan(changes, formalPaths);
  if (selection.everything.length > 0) {
    return everyJob(
      `the rules select every check for ${shortList(selection.everything, 3)}`,
    );
  }
  const changed = plural(
    new Set(changes.map(({ path }) => path)).size,
    "changed path",
  );
  return scopeOf((job) => {
    const checksOfJob: readonly CheckId[] = ciJobs[job];
    const selected = checksOfJob.filter((id) => selection.checks.has(id));
    if (selected.length === 0) {
      return {
        runs: false,
        reason: `none of its checks (${checksOfJob.join(", ")}) is selected by the ${changed}`,
      };
    }
    const paths = [
      ...new Set(selected.flatMap((id) => selection.checks.get(id) ?? [])),
    ];
    return {
      runs: true,
      reason: `${shortList(paths, 3)} select${paths.length === 1 ? "s" : ""} ${selected.join(", ")}`,
    };
  });
}

export function readScope(
  root: string,
  base: string | undefined,
  env: NodeJS.ProcessEnv,
): Decision {
  const git = gitIn(root, env);
  const scopeOfDiff = (...range: string[]): Scope => {
    const diff = git("diff", "--name-status", "-M", "-z", ...range);
    if (diff.status !== 0) {
      return everyJob(
        `git diff ${range.join(" ")} failed: ${diff.stderr.trim()}`,
      );
    }
    return decideScope(nameStatusRecords(diff.stdout), readFormalPaths(root));
  };
  const resolves = (revision: string) =>
    git("rev-parse", "--verify", "--quiet", `${revision}^{commit}`).status ===
    0;

  if (base !== undefined) {
    const compared = `${base}...HEAD, the commits on HEAD since its merge base with ${base}`;
    if (!resolves(base)) {
      return { compared, scope: everyJob(`${base} did not resolve`) };
    }
    return { compared, scope: scopeOfDiff(`${base}...HEAD`) };
  }

  const compared =
    "HEAD^1 HEAD, the pull request's merge commit against its base";
  const event = env.GITHUB_EVENT_NAME ?? "";
  if (event !== "pull_request") {
    return {
      compared,
      scope: everyJob(
        `GITHUB_EVENT_NAME is "${event}", and only pull_request is scoped`,
      ),
    };
  }
  const head = git("rev-parse", "--verify", "--quiet", "HEAD^{commit}");
  const sha = env.GITHUB_SHA ?? "";
  if (head.status !== 0 || head.stdout.trim() !== sha) {
    return {
      compared,
      scope: everyJob(
        `HEAD is not GITHUB_SHA "${sha}", so it is not the merge commit made for the pull request`,
      ),
    };
  }
  const commitAndParents = git("rev-list", "--parents", "-n", "1", "HEAD");
  if (commitAndParents.status !== 0) {
    return {
      compared,
      scope: everyJob(
        `git rev-list could not read HEAD and its parents: ${commitAndParents.stderr.trim()}`,
      ),
    };
  }
  const parents = commitAndParents.stdout.trim().split(" ").slice(1);
  if (parents.length !== 2) {
    return {
      compared,
      scope: everyJob(
        `HEAD has ${plural(parents.length, "parent")} in this clone, and the merge commit of a pull request has 2`,
      ),
    };
  }
  return { compared, scope: scopeOfDiff("HEAD^1", "HEAD") };
}

const lineBreaking = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

function oneLine(text: string): string {
  return text.replace(
    lineBreaking,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function renderDecision({ compared, scope }: Decision): string {
  return [
    `Change: ${compared}.`,
    ...jobs.map(
      (job) =>
        `${job}: ${scope[job].runs ? "runs" : "out of scope"}, because ${scope[job].reason}`,
    ),
  ]
    .map((line) => `${oneLine(line)}\n`)
    .join("");
}

function outputLines(scope: Scope): string {
  return jobs
    .map(
      (job) =>
        `${job}=${scope[job].runs}\n${job}-reason=${oneLine(scope[job].reason)}\n`,
    )
    .join("");
}

function report(env: NodeJS.ProcessEnv): 0 | 1 {
  if (env.CI_SCOPE_RUNS !== "false") {
    process.stdout.write(
      `${oneLine(`::error::The scope step produced no decision for this job, so its heavy steps did not run: CI_SCOPE_RUNS is "${env.CI_SCOPE_RUNS ?? ""}", not false.`)}\n`,
    );
    return 1;
  }
  const line = oneLine(
    `This job's heavy steps did not run, because ${env.CI_SCOPE_REASON ?? ""}.`,
  );
  process.stdout.write(`${line}\n`);
  const summary = env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary !== "") {
    appendFileSync(summary, `${line}\n`);
  }
  return 0;
}

type Command =
  | { command: "decide"; base: string | undefined }
  | { command: "report" };

function parseArguments(argv: readonly string[]): Command | { error: string } {
  const [first, base, ...rest] = argv;
  if (first === undefined) return { command: "decide", base: undefined };
  if (first === "report" && base === undefined) return { command: "report" };
  if (
    first === "--base" &&
    base !== undefined &&
    base !== "" &&
    !base.startsWith("-") &&
    rest.length === 0
  ) {
    return { command: "decide", base };
  }
  return { error: `Unknown arguments: ${argv.join(" ")}` };
}

function main(): void {
  const parsed = parseArguments(process.argv.slice(2));
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.command === "report") {
    process.exitCode = report(process.env);
    return;
  }
  const decision = readScope(process.cwd(), parsed.base, process.env);
  process.stdout.write(renderDecision(decision));
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined && output !== "") {
    appendFileSync(output, outputLines(decision.scope));
  }
}

if (import.meta.main) main();
