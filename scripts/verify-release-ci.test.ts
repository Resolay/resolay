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
const checklistReference = {
  path: `${repository}/.github/workflows/authentik-checklist.yml@${commit}`,
  sha: commit,
};
const success = {
  id: 123,
  head_sha: commit,
  event: "push",
  head_branch: "main",
  path: ".github/workflows/ci.yml",
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  referenced_workflows: [checklistReference],
  status: "completed",
  conclusion: "success",
  run_number: 1,
  run_attempt: 1,
};
const checklist = {
  name: "authentik-checklist / authentik-checklist",
  head_sha: commit,
  run_id: success.id,
  run_attempt: success.run_attempt,
  status: "completed",
  conclusion: "success",
};

function verify(
  pages: Record<string, unknown>[][],
  {
    exit = 0,
    jobs = [[checklist]],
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
  "api --method GET --paginate repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs -f head_sha=$GITHUB_SHA -f event=push -f branch=main")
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

test("the release accepts successful CI and Authentik for the exact push to main", () => {
  const result = verify([[success]]);
  expect(result.status).toBe(0);
  expect(result.output).toContain(
    `CI and the Authentik checklist passed for ${commit} on main in run 123`,
  );
});

test.each([
  { kind: "no run", runs: [] },
  { kind: "another commit", runs: [{ ...success, head_sha: "b".repeat(40) }] },
  { kind: "a pull request", runs: [{ ...success, event: "pull_request" }] },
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
  const result = verify([[success]], { exit: 1 });
  expect(result.status).toBe(1);
  expect(result.output).toContain(
    "Re-run the failed Release jobs after the Actions API is available",
  );
});

test.each([
  { kind: "an absent reference", references: [] },
  {
    kind: "another checklist file",
    references: [
      {
        ...checklistReference,
        path: "example/project/.github/workflows/other.yml",
      },
    ],
  },
  {
    kind: "another checklist revision",
    references: [{ ...checklistReference, sha: "b".repeat(40) }],
  },
])("the release refuses CI with $kind", ({ references }) => {
  const result = verify([[{ ...success, referenced_workflows: references }]]);
  expect(result.status).toBe(1);
  expect(result.output).toContain("no successful Authentik checklist");
});

test("the release refuses CI with an absent checklist job", () => {
  const result = verify([[success]], { jobs: [[]] });
  expect(result.status).toBe(1);
  expect(result.output).toContain("no successful Authentik checklist");
});

test.each([
  { kind: "with another name", changes: { name: "some other job" } },
  { kind: "for another commit", changes: { head_sha: "b".repeat(40) } },
  { kind: "in another run", changes: { run_id: 456 } },
  { kind: "from a newer attempt than CI", changes: { run_attempt: 2 } },
  { kind: "without an attempt", changes: { run_attempt: null } },
  { kind: "that has not completed", changes: { status: "in_progress" } },
  ...["failure", "cancelled", "skipped"].map((conclusion) => ({
    kind: `with conclusion ${conclusion}`,
    changes: { conclusion },
  })),
])("the release refuses a checklist job $kind", ({ changes }) => {
  const result = verify([[success]], {
    jobs: [[{ ...checklist, ...changes }]],
  });
  expect(result.status).toBe(1);
  expect(result.output).toContain("no successful Authentik checklist");
});

test("the release accepts a successful checklist inherited by a CI rerun", () => {
  const result = verify([[{ ...success, run_attempt: 2 }]]);
  expect(result.status).toBe(0);
});

test("the release refuses a newer failed checklist despite an earlier success", () => {
  const result = verify([[{ ...success, run_attempt: 2 }]], {
    jobs: [
      [{ ...checklist, run_attempt: 2, conclusion: "failure" }],
      [checklist],
    ],
  });
  expect(result.status).toBe(1);
  expect(result.output).toContain("no successful Authentik checklist");
});

test("a checklist API error blocks the release even after a page reports success", () => {
  const result = verify([[success]], { jobsExit: 1 });
  expect(result.status).toBe(1);
  expect(result.output).toContain("no successful Authentik checklist");
});
