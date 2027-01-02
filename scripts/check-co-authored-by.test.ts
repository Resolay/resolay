import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { parse } from "yaml";
import { findCoAuthoredByLines } from "./check-co-authored-by.ts";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const checkScript = fileURLToPath(
  new URL("check-co-authored-by.ts", import.meta.url),
);

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function createTempRepo(): {
  dir: string;
  commit: (file: string, content: string, message: string) => string;
} {
  const dir = mkdtempSync(join(tmpdir(), "resolay-co-authored-by-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-b", "main"]);
  const commit = (file: string, content: string, message: string): string => {
    writeFileSync(join(dir, file), content);
    git(dir, ["add", file]);
    git(dir, ["commit", "-m", message]);
    return git(dir, ["rev-parse", "HEAD"]);
  };
  return { dir, commit };
}

function runCheck(cwd: string, env: Record<string, string>) {
  return spawnSync(process.execPath, [checkScript], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...env,
    },
  });
}

test.each([
  "Co-authored-by: Example <example@example.com>",
  "co-authored-by: Example <example@example.com>",
  "CO-AUTHORED-BY: Example <example@example.com>",
  "   Co-Authored-By: Example <example@example.com>",
  "\tco-authored-by: Bot <bot@example.com>",
])("fails when a commit message contains %j", (trailer) => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Initial commit");
  const head = repo.commit("b.txt", "change\n", `Add feature\n\n${trailer}`);

  const result = runCheck(repo.dir, {
    EVENT_NAME: "pull_request",
    BASE_SHA: base,
    HEAD_SHA: head,
    PR_BODY: "Clean description",
  });

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`commit ${head}: ${trailer}`);
});

test("fails when one of multiple commits in base..head contains Co-authored-by", () => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  repo.commit("b.txt", "one\n", "First clean commit");
  const offending = repo.commit(
    "c.txt",
    "two\n",
    "Second commit\n\nco-authored-by: Someone <someone@example.com>",
  );
  const head = repo.commit("d.txt", "three\n", "Third clean commit");

  const result = runCheck(repo.dir, {
    EVENT_NAME: "pull_request",
    BASE_SHA: base,
    HEAD_SHA: head,
    PR_BODY: "",
  });

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    `commit ${offending}: co-authored-by: Someone <someone@example.com>`,
  );
});

test.each([
  "Summary\n\nCo-authored-by: Example <example@example.com>",
  "Summary\r\n\r\n  CO-AUTHORED-BY: Example <example@example.com>",
  "Summary\n\tco-authored-by: Example <example@example.com>",
])("fails when the pull request body contains %j", (prBody) => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  const head = repo.commit("b.txt", "change\n", "Clean commit");

  const result = runCheck(repo.dir, {
    EVENT_NAME: "pull_request",
    BASE_SHA: base,
    HEAD_SHA: head,
    PR_BODY: prBody,
  });

  expect(result.status).toBe(1);
  expect(result.stderr).toContain("pull request body:");
  expect(result.stderr.toLowerCase()).toContain("co-authored-by:");
});

test("succeeds when commits and pull request body have no Co-authored-by lines, including from a synthetic merge commit", () => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  git(repo.dir, ["checkout", "-b", "feature"]);
  repo.commit(
    "b.txt",
    "one\n",
    "Discuss Co-authored-by policy in the middle of a line",
  );
  const head = repo.commit("c.txt", "two\n", "Second clean commit");
  git(repo.dir, ["checkout", "main"]);
  repo.commit("main.txt", "main\n", "Unrelated main commit");
  git(repo.dir, ["merge", "--no-ff", "feature", "-m", "Merge feature"]);

  const result = runCheck(repo.dir, {
    EVENT_NAME: "pull_request",
    BASE_SHA: base,
    HEAD_SHA: head,
    PR_BODY: "Summary mentioning Co-authored-by inline only.",
  });

  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
});

test("checks commit range on merge_group and fails on Co-authored-by", () => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  const cleanHead = repo.commit("b.txt", "clean\n", "Clean change");

  const cleanResult = runCheck(repo.dir, {
    EVENT_NAME: "merge_group",
    BASE_SHA: base,
    HEAD_SHA: cleanHead,
  });
  expect(cleanResult.status).toBe(0);
  expect(cleanResult.stderr).toBe("");

  const badHead = repo.commit(
    "c.txt",
    "bad\n",
    "Bad change\n\nCo-authored-by: Pair <pair@example.com>",
  );
  const badResult = runCheck(repo.dir, {
    EVENT_NAME: "merge_group",
    BASE_SHA: base,
    HEAD_SHA: badHead,
  });
  expect(badResult.status).toBe(1);
  expect(badResult.stderr).toContain(
    `commit ${badHead}: Co-authored-by: Pair <pair@example.com>`,
  );
});

test.each(["push", "workflow_dispatch", "schedule"])(
  "exits cleanly on %s events without PR or merge_group SHAs",
  (eventName) => {
    const repo = createTempRepo();
    const result = runCheck(repo.dir, {
      EVENT_NAME: eventName,
      BASE_SHA: "",
      HEAD_SHA: "",
      PR_BODY: "",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  },
);

test("findCoAuthoredByLines ignores inline mentions and matches CRLF lines", () => {
  expect(
    findCoAuthoredByLines(
      "Note about Co-authored-by: in text\r\n  Co-Authored-By: A <a@b.c>\r\n",
    ),
  ).toEqual(["  Co-Authored-By: A <a@b.c>"]);
});

test("ci.yml runs the check inside check-parts and passes event fields via env", () => {
  const workflow = parse(
    readFileSync(join(repositoryRoot, ".github/workflows/ci.yml"), "utf8"),
  ) as {
    jobs: Record<
      string,
      {
        steps?: {
          name?: string;
          if?: string;
          env?: Record<string, string>;
          run?: string;
        }[];
      }
    >;
  };

  expect(Object.keys(workflow.jobs)).toEqual([
    "check-parts",
    "check",
    "e2e-parts",
    "e2e",
    "image",
  ]);
  const step = workflow.jobs["check-parts"]?.steps?.find(
    (item) => item.run === "node scripts/check-co-authored-by.ts",
  );
  const expression = (inner: string) => `\${{ ${inner} }}`;
  expect(step).toBeDefined();
  expect(step?.if).toBe("matrix.part == 2");
  expect(step?.env).toEqual({
    EVENT_NAME: expression("github.event_name"),
    BASE_SHA: expression(
      "github.event.pull_request.base.sha || github.event.merge_group.base_sha",
    ),
    HEAD_SHA: expression(
      "github.event.pull_request.head.sha || github.event.merge_group.head_sha",
    ),
    PR_BODY: expression("github.event.pull_request.body"),
  });
});
