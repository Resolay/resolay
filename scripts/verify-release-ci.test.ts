import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("..", import.meta.url));
const release = parse(
  readFileSync(join(root, ".github/workflows/release.yml"), "utf8"),
);
const verifyCI = release.jobs.verify.steps.find(
  (step: { id?: string }) => step.id === "ci",
).run;
const commit = "a".repeat(40);
const success = {
  head_sha: commit,
  event: "push",
  head_branch: "main",
  status: "completed",
  conclusion: "success",
  run_number: 1,
  run_attempt: 1,
};

function verify(pages: Record<string, unknown>[][], exit = 0) {
  const directory = mkdtempSync(join(tmpdir(), "resolay-verify-release-ci-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    join(directory, "gh"),
    `#!/usr/bin/env bash
if [ "$*" != "api --method GET --paginate repos/example/project/actions/workflows/ci.yml/runs -f head_sha=$GITHUB_SHA -f event=push -f branch=main" ]; then
  echo "Unexpected Actions API request" >&2
  exit 2
fi
printf '%s\\n' "$CI_PAGES"
exit "$CI_API_EXIT"
`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", ["-e", "-c", verifyCI], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "example/project",
      GITHUB_SHA: commit,
      CI_PAGES: pages
        .map((workflow_runs) => JSON.stringify({ workflow_runs }))
        .join("\n"),
      CI_API_EXIT: String(exit),
    },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

test("the release accepts successful CI for the exact push to main", () => {
  const result = verify([[success]]);
  expect(result.status).toBe(0);
  expect(result.output).toContain(`CI passed for ${commit} on main`);
});

test.each([
  { kind: "no run", runs: [] },
  { kind: "another commit", runs: [{ ...success, head_sha: "b".repeat(40) }] },
  { kind: "a pull request", runs: [{ ...success, event: "pull_request" }] },
  { kind: "another branch", runs: [{ ...success, head_branch: "other" }] },
])("the release refuses $kind without matching CI", ({ runs }) => {
  const result = verify([runs]);
  expect(result.status).toBe(1);
  expect(result.output).toContain("release the next patch version");
});

test("the release waits for a CI rerun even if an earlier attempt succeeded", () => {
  const result = verify([
    [{ ...success, run_attempt: 2, status: "in_progress", conclusion: null }],
    [success],
  ]);
  expect(result.status).toBe(1);
  expect(result.output).toContain("Wait for it to succeed");
});

test.each(["failure", "cancelled", "skipped"])(
  "the release refuses CI when the latest run concluded with %s",
  (conclusion) => {
    const result = verify([
      [{ ...success, run_number: 2, conclusion }, success],
    ]);
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      `concluded with ${conclusion}. Re-run that CI`,
    );
  },
);

test("an API error blocks the release even after a page reports successful CI", () => {
  const result = verify([[success]], 1);
  expect(result.status).toBe(1);
  expect(result.output).toContain(
    "Re-run the failed Release jobs after the Actions API is available",
  );
});

const repository = "example/project";
const checklistPath = `${repository}/.github/workflows/authentik-checklist.yml@${commit}`;
const caller = {
  id: 123,
  run_number: 5,
  run_attempt: 2,
  event: "push",
  head_branch: "main",
  path: ".github/workflows/docs.yml",
  head_sha: commit,
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  status: "completed",
  referenced_workflows: [{ path: checklistPath, sha: commit }],
};
const checklist = {
  name: "authentik-checklist / authentik-checklist",
  run_id: 123,
  run_attempt: 2,
  head_sha: commit,
  status: "completed",
  conclusion: "success",
};
type ChecklistJob = Omit<typeof checklist, "conclusion"> & {
  conclusion: string | null;
};
const unfinished = { ...checklist, status: "in_progress", conclusion: null };
const foreign = "elsewhere/project";
const otherCommit = "b".repeat(40);

function verifyChecklist({
  callers = [caller],
  jobs = [checklist],
  nextJobs = jobs,
  apiExit = 0,
  jobsExit = 0,
}: {
  callers?: (typeof caller)[];
  jobs?: ChecklistJob[];
  nextJobs?: ChecklistJob[];
  apiExit?: number;
  jobsExit?: number;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "resolay-release-authentik-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const marker = join(directory, "polled");
  const jobReads = join(directory, "job-reads");
  writeFileSync(
    join(directory, "gh"),
    `#!/usr/bin/env bash
case "$*" in
  "api --method GET --paginate repos/$GITHUB_REPOSITORY/actions/workflows/docs.yml/runs -f head_sha=$GITHUB_SHA -f event=push -f branch=main")
    printf '%s\\n' "$CALLERS"
    exit "$API_EXIT"
    ;;
  "api --paginate repos/$GITHUB_REPOSITORY/actions/runs/123/attempts/2/jobs")
    echo job >> "$JOB_READS"
    if test -f "$MARKER"; then printf '%s\\n' "$NEXT_JOBS"; else printf '%s\\n' "$JOBS"; fi
    exit "$JOBS_EXIT"
    ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(join(directory, "sleep"), '#!/bin/bash\ntouch "$MARKER"\n', {
    mode: 0o755,
  });
  const result = spawnSync(
    "scripts/verify-release-authentik.sh",
    ["docs.yml", "push", "main", "2"],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        GITHUB_REPOSITORY: repository,
        GITHUB_SHA: commit,
        MARKER: marker,
        JOB_READS: jobReads,
        CALLERS:
          callers
            .map((run) => JSON.stringify({ workflow_runs: [run] }))
            .join("\n") || '{"workflow_runs":[]}',
        JOBS: JSON.stringify({ jobs }),
        NEXT_JOBS: JSON.stringify({ jobs: nextJobs }),
        API_EXIT: String(apiExit),
        JOBS_EXIT: String(jobsExit),
      },
    },
  );
  return {
    status: result.status,
    decision: result.stdout.trim(),
    error: result.stderr.trim(),
    jobReads: existsSync(jobReads)
      ? readFileSync(jobReads, "utf8").trim().split("\n").length
      : 0,
  };
}

test("the release reuses a successful checklist for the tagged commit", () => {
  expect(verifyChecklist()).toMatchObject({
    status: 0,
    decision: "success",
  });
});

test.each([
  { kind: "caller", input: { callers: [] } },
  { kind: "checklist job", input: { jobs: [] } },
])("the release calls the checklist when the $kind is missing", ({ input }) => {
  expect(verifyChecklist(input)).toMatchObject({
    status: 0,
    decision: "missing",
    error: "",
  });
});

test.each([
  { kind: "repository", changes: { repository: { full_name: foreign } } },
  {
    kind: "source repository",
    changes: { head_repository: { full_name: foreign } },
  },
  { kind: "workflow file", changes: { path: ".github/workflows/other.yml" } },
  { kind: "commit", changes: { head_sha: otherCommit } },
  { kind: "event", changes: { event: "pull_request" } },
  { kind: "branch", changes: { head_branch: "other" } },
])("the release refuses a caller from another $kind", ({ changes }) => {
  expect(
    verifyChecklist({ callers: [{ ...caller, ...changes }] }),
  ).toMatchObject({
    status: 1,
    decision: "",
    error: expect.stringContaining("checklist caller does not match"),
  });
});

test.each([
  {
    kind: "workflow file",
    ref: {
      path: checklistPath.replace("authentik-checklist.yml", "other.yml"),
      sha: commit,
    },
  },
  { kind: "commit", ref: { path: checklistPath, sha: otherCommit } },
])(
  "the release refuses a checklist reference with another $kind",
  ({ ref }) => {
    expect(
      verifyChecklist({
        callers: [{ ...caller, referenced_workflows: [ref] }],
      }),
    ).toMatchObject({
      status: 1,
      decision: "",
      error: expect.stringContaining("did not call the checklist"),
    });
  },
);

test.each([
  { kind: "of another commit", changes: { head_sha: otherCommit } },
  { kind: "of another run", changes: { run_id: 456 } },
  { kind: "of another attempt", changes: { run_attempt: 1 } },
  { kind: "that failed", changes: { conclusion: "failure" } },
  { kind: "that was cancelled", changes: { conclusion: "cancelled" } },
  { kind: "that was skipped", changes: { conclusion: "skipped" } },
])("the release refuses a checklist $kind", ({ changes }) => {
  expect(
    verifyChecklist({ jobs: [{ ...checklist, ...changes }] }),
  ).toMatchObject({
    status: 1,
    decision: "",
    error: expect.stringContaining("checklist did not pass"),
  });
});

test("the release checks the latest caller attempt", () => {
  expect(
    verifyChecklist({ callers: [caller, { ...caller, run_attempt: 1 }] }),
  ).toMatchObject({ status: 0, decision: "success" });
});

test("the release waits for a running checklist to complete successfully", () => {
  expect(
    verifyChecklist({ jobs: [unfinished], nextJobs: [checklist] }),
  ).toMatchObject({
    status: 0,
    decision: "success",
  });
});

test("the release waits for the checklist job to appear in a running caller", () => {
  expect(
    verifyChecklist({
      callers: [{ ...caller, status: "in_progress" }],
      jobs: [],
      nextJobs: [checklist],
    }),
  ).toMatchObject({ status: 0, decision: "success" });
});

test("the release stops waiting for an unfinished checklist at its limit", () => {
  expect(verifyChecklist({ jobs: [unfinished] })).toMatchObject({
    status: 1,
    decision: "",
    error: expect.stringContaining("Timed out"),
    jobReads: 2,
  });
});

test("the release refuses more than one matching job in an attempt", () => {
  const result = verifyChecklist({ jobs: [checklist, checklist] });
  expect(result.status).not.toBe(0);
  expect(result).toMatchObject({
    decision: "",
    error: expect.stringContaining("Multiple checklist jobs"),
  });
});

test.each([{ apiExit: 23 }, { jobsExit: 23 }])(
  "the release refuses partial results after an Actions API error %j",
  (input) => {
    expect(verifyChecklist(input)).toMatchObject({ status: 23, decision: "" });
  },
);
