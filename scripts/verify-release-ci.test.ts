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
