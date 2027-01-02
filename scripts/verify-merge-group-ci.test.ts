import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { parse } from "yaml";

const scripts = fileURLToPath(new URL(".", import.meta.url));
type Job = {
  needs?: string | string[];
  uses?: string;
  steps?: { uses?: string }[];
};
const jobsOf = (workflow: string): Record<string, Job> =>
  parse(readFileSync(join(scripts, "..", workflow), "utf8")).jobs;
const ci = jobsOf(".github/workflows/ci.yml");
const localUses = (jobs: Record<string, Job>) =>
  Object.entries(jobs).flatMap(([name, { uses, steps = [] }]) =>
    [{ uses }, ...steps]
      .filter((step) => step.uses?.startsWith("./"))
      .map((step) => `${name}: ${step.uses}`),
  );
const needed = Object.values(ci).flatMap(({ needs = [] }) => needs);
const jobsThatNothingNeeds = Object.keys(ci).filter(
  (job) => !needed.includes(job),
);
const repository = "example/project";
const now = Date.parse("2026-01-01T12:00:00Z") / 1000;
const secondsAgo = (seconds: number) =>
  new Date((now - seconds) * 1000).toISOString().replace(".000Z", "Z");

const fakeGh = `#!/usr/bin/env bash
echo "$*" >>"$GH_CALLS"
case "$*" in
  "api --method GET --paginate repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs -f head_sha=$GITHUB_SHA -f event=merge_group")
    printf '%s\\n' "$RUN_PAGES"
    exit "$RUNS_EXIT"
    ;;
  "api --method GET --paginate repos/$GITHUB_REPOSITORY/actions/runs/123/jobs -f filter=latest")
    printf '%s\\n' "$JOB_PAGES"
    exit "$JOBS_EXIT"
    ;;
  *) exit 2 ;;
esac
`;

type Files = Record<string, string>;
type Changes = Record<string, unknown>;

const version = (value: string) => JSON.stringify({ version: value });
const parent: Files = {
  "package.json": version("0.5.0"),
  ".github/workflows/ci.yml": "name: CI\n",
};
const change: Files = { "README.md": "A change\n" };

function pushed(commits: Files[] = [parent, change]) {
  const directory = mkdtempSync(join(tmpdir(), "resolay-merge-group-ci-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const clone = join(directory, "clone");
  const bin = join(directory, "bin");
  const calls = join(directory, "calls");
  const output = join(directory, "output");
  mkdirSync(clone);
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), fakeGh, { mode: 0o755 });
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: clone, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  for (const files of commits) {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(clone, name)), { recursive: true });
      writeFileSync(join(clone, name), text);
    }
    git("add", ".");
    git("commit", "--quiet", "--message=Change");
  }
  const commit = git("rev-parse", "HEAD");
  const run = (changes: Changes = {}) => ({
    id: 123,
    head_sha: commit,
    event: "merge_group",
    head_branch: "gh-readonly-queue/main/pr-1-base",
    path: ".github/workflows/ci.yml",
    repository: { full_name: repository },
    head_repository: { full_name: repository },
    status: "completed",
    conclusion: "success",
    run_number: 1,
    run_attempt: 1,
    updated_at: secondsAgo(60),
    ...changes,
  });
  const jobs = [...jobsThatNothingNeeds, "check (1)", "e2e (workspace 1)"].map(
    (name) => ({
      name,
      head_sha: commit,
      run_id: 123,
      run_attempt: 1,
      status: "completed",
      conclusion: "success",
    }),
  );
  const verify = ({
    runs = [[run()]],
    jobPages = [jobs],
    env = {},
  }: {
    runs?: Changes[][];
    jobPages?: Changes[][];
    env?: Record<string, string>;
  } = {}) => {
    writeFileSync(output, "");
    rmSync(calls, { force: true });
    const result = spawnSync(
      "bash",
      [join(scripts, "verify-merge-group-ci.sh")],
      {
        cwd: clone,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: repository,
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_SHA: commit,
          MAX_AGE_SECONDS: "",
          NOW_EPOCH: String(now),
          GH_CALLS: calls,
          RUN_PAGES: runs
            .map((workflow_runs) => JSON.stringify({ workflow_runs }))
            .join("\n"),
          RUNS_EXIT: "0",
          JOB_PAGES: jobPages
            .map((jobs) => JSON.stringify({ jobs }))
            .join("\n"),
          JOBS_EXIT: "0",
          ...env,
        },
      },
    );
    return {
      status: result.status,
      text: result.stdout + result.stderr,
      output: readFileSync(output, "utf8"),
      askedGitHub: existsSync(calls),
    };
  };
  return { run, jobs, verify };
}

const verified = { status: 0, output: "verified=true\n" };
const runsCI = { status: 0, output: "verified=false\n" };

test("CI is skipped for a commit whose jobs all passed in the merge queue", () => {
  const result = pushed().verify();
  expect(result).toMatchObject(verified);
  expect(result.text).toMatch(/^::notice::.* in merge queue run 123\.$/m);
});

test("Main calls CI directly and uses no other local workflow or action outside a release", () => {
  expect(localUses(jobsOf(".github/workflows/main.yml")).toSorted()).toEqual([
    "ci: ./.github/workflows/ci.yml",
    "full: ./.github/workflows/full.yml",
  ]);
  expect(localUses(ci)).toEqual([]);
});

test("CI is skipped when only a workflow that CI on main does not use changed", () => {
  const result = pushed([
    parent,
    { ".github/workflows/steadiness.yml": "name: Changed\n" },
  ]).verify();
  expect(result).toMatchObject(verified);
});

test("the run and its jobs are found on any page", () => {
  const { run, jobs, verify } = pushed();
  const other = run({ id: 7, run_number: 9, path: ".github/workflows/x.yml" });
  const result = verify({
    runs: [[other], [run()]],
    jobPages: [jobs.slice(0, 2), jobs.slice(2)],
  });
  expect(result).toMatchObject(verified);
});

test("a re-run of failed jobs in the merge queue keeps the jobs that passed before", () => {
  const { run, jobs, verify } = pushed();
  const [rerun, ...inherited] = jobs;
  const result = verify({
    runs: [[run({ run_attempt: 2 })]],
    jobPages: [[{ ...rerun, run_attempt: 2 }, ...inherited]],
  });
  expect(result).toMatchObject(verified);
});

test.each([
  { kind: "another commit", changes: { head_sha: "b".repeat(40) } },
  { kind: "another event", changes: { event: "pull_request" } },
  { kind: "no branch", changes: { head_branch: null } },
  {
    kind: "the queue of another branch",
    changes: { head_branch: "gh-readonly-queue/other/pr-1-base" },
  },
  {
    kind: "another workflow file",
    changes: { path: ".github/workflows/other.yml" },
  },
  {
    kind: "another repository",
    changes: { repository: { full_name: "other/project" } },
  },
  {
    kind: "another source repository",
    changes: { head_repository: { full_name: "other/project" } },
  },
])("CI runs when the only run is for $kind", ({ changes }) => {
  const { run, verify } = pushed();
  const result = verify({ runs: [[run(changes)]] });
  expect(result).toMatchObject(runsCI);
  expect(result.text).toContain("is missing");
});

test("CI runs when there is no merge queue run", () => {
  const result = pushed().verify({ runs: [[]] });
  expect(result).toMatchObject(runsCI);
  expect(result.text).toContain("is missing");
});

test.each([
  {
    changes: { status: "in_progress", conclusion: null },
    reason: "unfinished",
  },
  { changes: { conclusion: "failure" }, reason: "unsuccessful" },
  { changes: { conclusion: "cancelled" }, reason: "unsuccessful" },
])(
  "CI runs when the latest run is $reason, also after an earlier success: $changes",
  ({ changes, reason }) => {
    const { run, verify } = pushed();
    for (const runs of [
      [run(changes)],
      [run(), run({ ...changes, id: 124, run_number: 2 })],
      [run({ ...changes, run_attempt: 2 }), run()],
    ]) {
      const result = verify({ runs: [runs] });
      expect(result).toMatchObject(runsCI);
      expect(result.text).toContain(`is ${reason}`);
    }
  },
);

test.each([
  { age: 1800, maxAge: "", expected: verified },
  { age: 1801, maxAge: "", expected: runsCI },
  { age: 100, maxAge: "100", expected: verified },
  { age: 101, maxAge: "100", expected: runsCI },
  { age: -60, maxAge: "", expected: verified },
  { age: -61, maxAge: "", expected: runsCI },
])(
  "a run that ended $age seconds ago, with the limit '$maxAge', gives $expected.output",
  ({ age, maxAge, expected }) => {
    const { run, verify } = pushed();
    const result = verify({
      runs: [[run({ updated_at: secondsAgo(age) })]],
      env: { MAX_AGE_SECONDS: maxAge },
    });
    expect(result).toMatchObject(expected);
  },
);

test.each(jobsThatNothingNeeds)(
  "CI runs when the run has no %s job",
  (name) => {
    const { jobs, verify } = pushed();
    const result = verify({
      jobPages: [jobs.filter((job) => job.name !== name)],
    });
    expect(result).toMatchObject(runsCI);
  },
);

test.each([
  { kind: "for another commit", changes: { head_sha: "b".repeat(40) } },
  { kind: "in another run", changes: { run_id: 456 } },
  { kind: "from a newer attempt than the run", changes: { run_attempt: 2 } },
  { kind: "without an attempt", changes: { run_attempt: null } },
  { kind: "that has not completed", changes: { status: "in_progress" } },
  { kind: "that failed", changes: { conclusion: "failure" } },
  { kind: "that was skipped", changes: { conclusion: "skipped" } },
])("CI runs when the run has a job $kind", ({ changes }) => {
  const { jobs, verify } = pushed();
  const last = { ...jobs.at(-1), ...changes };
  const result = verify({ jobPages: [jobs.slice(0, -1), [last]] });
  expect(result).toMatchObject(runsCI);
});

test.each(["RUNS_EXIT", "JOBS_EXIT"])(
  "CI runs when the GitHub API fails after a complete answer (%s)",
  (failure) => {
    const result = pushed().verify({ env: { [failure]: "1" } });
    expect(result).toMatchObject(runsCI);
    expect(result.text).toContain("::warning::");
  },
);

test.each([
  { kind: "a re-run", env: { GITHUB_RUN_ATTEMPT: "2" } },
  { kind: "a commit without a parent", commits: [parent] },
  {
    kind: "a changed Main workflow",
    commits: [parent, { ".github/workflows/main.yml": "name: Changed\n" }],
  },
  {
    kind: "a changed CI workflow",
    commits: [parent, { ".github/workflows/ci.yml": "name: Changed\n" }],
  },
  {
    kind: "a changed version",
    commits: [parent, { "package.json": version("0.6.0") }],
  },
  { kind: "a missing version", commits: [parent, { "package.json": "{}" }] },
])(
  "CI runs for $kind without a question to GitHub",
  ({ commits, env = {} }) => {
    const result = pushed(commits).verify({ env });
    expect(result).toMatchObject({ ...runsCI, askedGitHub: false });
  },
);

test.each([
  { GITHUB_OUTPUT: "" },
  { GITHUB_OUTPUT: tmpdir() },
  { GITHUB_OUTPUT: tmpdir(), GITHUB_RUN_ATTEMPT: "2" },
  { MAX_AGE_SECONDS: "soon" },
  { MAX_AGE_SECONDS: "-1" },
  { NOW_EPOCH: "today" },
])("the check fails without a result for %o", (env) => {
  const result = pushed().verify({ env });
  expect(result.status).not.toBe(0);
  expect(result.output).toBe("");
});
