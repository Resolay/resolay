import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("..", import.meta.url));
const release = parse(
  readFileSync(join(root, ".github/workflows/release.yml"), "utf8"),
);
const verifyCI = release.jobs.verify.steps.at(-1).run;
const commit = "a".repeat(40);
const repository = "example/project";
const fullReference = {
  path: `${repository}/.github/workflows/full.yml@${commit}`,
  sha: commit,
};
const success = {
  id: 123,
  head_sha: commit,
  event: "push",
  head_branch: "main",
  path: ".github/workflows/main.yml",
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  referenced_workflows: [fullReference],
  status: "completed",
  conclusion: "success",
  run_number: 1,
  run_attempt: 1,
};
type Jobs = Record<string, { uses?: string; needs?: string | string[] }>;

function jobsOf(file: string): Jobs {
  return parse(readFileSync(join(root, file), "utf8")).jobs;
}

const jobsThatNothingNeeds = Object.entries(
  jobsOf(".github/workflows/full.yml"),
).flatMap(([caller, { uses = "" }]) => {
  const jobs = jobsOf(uses);
  const needed = Object.values(jobs).flatMap(({ needs = [] }) => needs);
  return Object.keys(jobs)
    .filter((job) => !needed.includes(job))
    .map((job) => `full / ${caller} / ${job}`);
});
const fullChecks = [
  ...jobsThatNothingNeeds,
  "full / ci / e2e (firefox 1)",
  "publish",
].map((name) => ({
  name,
  head_sha: commit,
  run_id: success.id,
  run_attempt: success.run_attempt,
  status: "completed",
  conclusion: "success",
}));

function verify(
  pages: Record<string, unknown>[][],
  {
    exit = 0,
    jobs = [fullChecks],
    jobsExit = 0,
  }: {
    exit?: number;
    jobs?: Record<string, unknown>[][];
    jobsExit?: number;
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "resolay-verify-release-ci-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    join(directory, "gh"),
    `#!/usr/bin/env bash
case "$*" in
  "api --method GET --paginate repos/$GITHUB_REPOSITORY/actions/workflows/main.yml/runs -f head_sha=$GITHUB_SHA -f event=push -f branch=main")
    printf '%s\\n' "$CI_PAGES"
    exit "$CI_API_EXIT"
    ;;
  "api --paginate repos/$GITHUB_REPOSITORY/actions/runs/123/jobs?filter=all")
    printf '%s\\n' "$JOB_PAGES"
    exit "$JOB_API_EXIT"
    ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", ["-e", "-c", verifyCI], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      GITHUB_REPOSITORY: repository,
      GITHUB_SHA: commit,
      CI_PAGES: pages
        .map((workflow_runs) => JSON.stringify({ workflow_runs }))
        .join("\n"),
      CI_API_EXIT: String(exit),
      JOB_PAGES: jobs.map((jobs) => JSON.stringify({ jobs })).join("\n"),
      JOB_API_EXIT: String(jobsExit),
    },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

test("the release accepts a push to main of the exact commit that passed every full check", () => {
  const result = verify([[success]]);
  expect(result.status).toBe(0);
  expect(result.output).toContain(
    `Every full check passed for ${commit} on main in run 123`,
  );
});

test.each([
  { kind: "no run", runs: [] },
  { kind: "another commit", runs: [{ ...success, head_sha: "b".repeat(40) }] },
  { kind: "a pull request", runs: [{ ...success, event: "pull_request" }] },
  { kind: "a scheduled run", runs: [{ ...success, event: "schedule" }] },
  { kind: "another branch", runs: [{ ...success, head_branch: "other" }] },
  {
    kind: "another workflow file",
    runs: [{ ...success, path: ".github/workflows/other.yml" }],
  },
  {
    kind: "another repository",
    runs: [{ ...success, repository: { full_name: "other/project" } }],
  },
  {
    kind: "another source repository",
    runs: [{ ...success, head_repository: { full_name: "other/project" } }],
  },
])("the release refuses $kind without a push run of the commit", ({ runs }) => {
  const result = verify([runs]);
  expect(result.status).toBe(1);
  expect(result.output).toContain("release the next patch version");
});

test("the release waits for a rerun even if an earlier attempt succeeded", () => {
  const result = verify([
    [{ ...success, run_attempt: 2, status: "in_progress", conclusion: null }],
    [success],
  ]);
  expect(result.status).toBe(1);
  expect(result.output).toContain("Wait for it to succeed");
});

test.each(["failure", "cancelled", "skipped"])(
  "the release refuses a commit whose latest run concluded with %s",
  (conclusion) => {
    const result = verify([
      [{ ...success, run_number: 2, conclusion }, success],
    ]);
    expect(result.status).toBe(1);
    expect(result.output).toContain(`concluded with ${conclusion}. Re-run it`);
  },
);

test("an API error blocks the release even after a page reports a successful run", () => {
  const result = verify([[success]], { exit: 1 });
  expect(result.status).toBe(1);
  expect(result.output).toContain(
    "Re-run the failed Release jobs after the Actions API is available",
  );
});

test.each([
  { kind: "an absent reference", references: [] },
  {
    kind: "another workflow",
    references: [
      {
        ...fullReference,
        path: "example/project/.github/workflows/other.yml",
      },
    ],
  },
  {
    kind: "another revision of the full checks",
    references: [{ ...fullReference, sha: "b".repeat(40) }],
  },
])("the release refuses a run with $kind", ({ references }) => {
  const result = verify([[{ ...success, referenced_workflows: references }]]);
  expect(result.status).toBe(1);
  expect(result.output).toContain("A full check did not pass");
});

test.each(jobsThatNothingNeeds)(
  "the release refuses a run without %s",
  (name) => {
    const result = verify([[success]], {
      jobs: [fullChecks.filter((job) => job.name !== name)],
    });
    expect(result.status).toBe(1);
    expect(result.output).toContain("A full check did not pass");
  },
);

test.each([
  { kind: "for another commit", changes: { head_sha: "b".repeat(40) } },
  { kind: "in another run", changes: { run_id: 456 } },
  { kind: "from a newer attempt than the run", changes: { run_attempt: 2 } },
  { kind: "without an attempt", changes: { run_attempt: null } },
  { kind: "that has not completed", changes: { status: "in_progress" } },
  ...["failure", "cancelled", "skipped"].map((conclusion) => ({
    kind: `with conclusion ${conclusion}`,
    changes: { conclusion },
  })),
])("the release refuses any full check $kind", ({ changes }) => {
  for (const { name } of fullChecks.filter((job) => job.name !== "publish")) {
    const result = verify([[success]], {
      jobs: [
        fullChecks.map((job) =>
          job.name === name ? { ...job, ...changes } : job,
        ),
      ],
    });
    expect(result.status, name).toBe(1);
    expect(result.output).toContain("A full check did not pass");
  }
});

test("the release accepts full checks inherited by a rerun", () => {
  const result = verify([[{ ...success, run_attempt: 2 }]]);
  expect(result.status).toBe(0);
});

test("the release refuses a newer failed check despite an earlier success", () => {
  const result = verify([[{ ...success, run_attempt: 2 }]], {
    jobs: [
      fullChecks.map((job) => ({
        ...job,
        run_attempt: 2,
        conclusion: "failure",
      })),
      fullChecks,
    ],
  });
  expect(result.status).toBe(1);
  expect(result.output).toContain("A full check did not pass");
});

test("an API error for the jobs blocks the release even after a page reports success", () => {
  const result = verify([[success]], { jobsExit: 1 });
  expect(result.status).toBe(1);
  expect(result.output).toContain("A full check did not pass");
});
