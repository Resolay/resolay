import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";

const checkScript = fileURLToPath(
  new URL("check-co-authored-by.ts", import.meta.url),
);

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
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

function runCheck(
  cwd: string,
  env: Record<string, string>,
): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [checkScript], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        ...env,
      },
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

async function startPullApiServer(
  responses: Record<string, { status?: number; body?: string | null }>,
): Promise<{ url: string; requestedPaths: string[] }> {
  const requestedPaths: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    requestedPaths.push(path);
    const match = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(path);
    const entry = match?.[1] ? responses[match[1]] : undefined;
    if (!entry) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(entry.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify({ body: entry.body ?? null }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requestedPaths };
}

function prEnv(
  base: string,
  head: string,
  apiUrl: string,
  prNumber = "1",
): Record<string, string> {
  return {
    EVENT_NAME: "pull_request",
    BASE_SHA: base,
    HEAD_SHA: head,
    PR_NUMBER: prNumber,
    GITHUB_REPOSITORY: "Resolay/resolay",
    GITHUB_TOKEN: "test-token",
    GITHUB_API_URL: apiUrl,
  };
}

test.each([
  "Co-authored-by: Example <example@example.com>",
  "co-authored-by: Example <example@example.com>",
  "CO-AUTHORED-BY: Example <example@example.com>",
  "   Co-Authored-By: Example <example@example.com>",
  "\tco-authored-by: Bot <bot@example.com>",
])("fails when a commit message contains %j", async (trailer) => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Initial commit");
  const head = repo.commit("b.txt", "change\n", `Add feature\n\n${trailer}`);
  const api = await startPullApiServer({
    "1": { body: "Clean description" },
  });

  const result = await runCheck(repo.dir, prEnv(base, head, api.url));

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`commit ${head}: ${trailer}`);
});

test("fails when one of multiple commits in base..head contains Co-authored-by", async () => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  repo.commit("b.txt", "one\n", "First clean commit");
  const offending = repo.commit(
    "c.txt",
    "two\n",
    "Second commit\n\nco-authored-by: Someone <someone@example.com>",
  );
  const head = repo.commit("d.txt", "three\n", "Third clean commit");
  const api = await startPullApiServer({ "1": { body: "" } });

  const result = await runCheck(repo.dir, prEnv(base, head, api.url));

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    `commit ${offending}: co-authored-by: Someone <someone@example.com>`,
  );
});

test.each([
  "Summary\n\nCo-authored-by: Example <example@example.com>",
  "Summary\r\n\r\n  CO-AUTHORED-BY: Example <example@example.com>",
  "Summary\n\tco-authored-by: Example <example@example.com>",
])("fails when the live pull request body contains %j", async (prBody) => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  const head = repo.commit("b.txt", "change\n", "Clean commit");
  const api = await startPullApiServer({ "43": { body: prBody } });

  const result = await runCheck(repo.dir, prEnv(base, head, api.url, "43"));

  expect(result.status).toBe(1);
  expect(result.stderr).toContain("pull request #43 body:");
  expect(result.stderr.toLowerCase()).toContain("co-authored-by:");
});

test("checks commits including a merge commit inside base..head and passes when clean", async () => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  git(repo.dir, ["checkout", "-b", "feature"]);
  repo.commit(
    "b.txt",
    "one\n",
    "Discuss Co-authored-by policy in the middle of a line",
  );
  git(repo.dir, ["checkout", "-b", "side", base]);
  repo.commit("side.txt", "side\n", "Side branch commit");
  git(repo.dir, ["checkout", "feature"]);
  git(repo.dir, ["merge", "--no-ff", "side", "-m", "Merge side into feature"]);
  const cleanHead = git(repo.dir, ["rev-parse", "HEAD"]);
  const api = await startPullApiServer({
    "42": { body: "Summary mentioning Co-authored-by inline only." },
  });

  const cleanResult = await runCheck(
    repo.dir,
    prEnv(base, cleanHead, api.url, "42"),
  );
  expect(cleanResult.status).toBe(0);
  expect(cleanResult.stderr).toBe("");

  git(repo.dir, ["checkout", "-b", "bad-side", base]);
  repo.commit("bad-side.txt", "bad\n", "Clean side commit");
  git(repo.dir, ["checkout", "feature"]);
  git(repo.dir, [
    "merge",
    "--no-ff",
    "bad-side",
    "-m",
    "Merge bad-side\n\nCo-authored-by: Merge Pair <pair@example.com>",
  ]);
  const badMergeHead = git(repo.dir, ["rev-parse", "HEAD"]);

  const badResult = await runCheck(
    repo.dir,
    prEnv(base, badMergeHead, api.url, "42"),
  );
  expect(badResult.status).toBe(1);
  expect(badResult.stderr).toContain(
    `commit ${badMergeHead}: Co-authored-by: Merge Pair <pair@example.com>`,
  );
});

test("fails on pull_request when the GitHub API returns an error", async () => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  const head = repo.commit("b.txt", "change\n", "Clean commit");
  const api = await startPullApiServer({ "44": { status: 500 } });

  const result = await runCheck(repo.dir, prEnv(base, head, api.url, "44"));

  expect(result.status).toBe(1);
  expect(result.stderr).toContain("HTTP 500");
});

test("checks commit range and live pull request body on merge_group without scanning commit subject issue refs", async () => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  const head = repo.commit("b.txt", "one\n", 'Revert "Old change (#999)"');
  const api = await startPullApiServer({
    "101": { body: "Clean body 101" },
  });

  const cleanResult = await runCheck(repo.dir, {
    EVENT_NAME: "merge_group",
    BASE_SHA: base,
    HEAD_SHA: head,
    MERGE_GROUP_HEAD_REF: "refs/heads/gh-readonly-queue/main/pr-101-abcdef1",
    GITHUB_REPOSITORY: "Resolay/resolay",
    GITHUB_TOKEN: "test-token",
    GITHUB_API_URL: api.url,
  });
  expect(cleanResult.status).toBe(0);
  expect(cleanResult.stderr).toBe("");
  expect(api.requestedPaths).toEqual(["/repos/Resolay/resolay/pulls/101"]);

  const badApi = await startPullApiServer({
    "101": { body: "Sneaky\n\n  co-authored-by: Pair <pair@example.com>" },
  });
  const badBodyResult = await runCheck(repo.dir, {
    EVENT_NAME: "merge_group",
    BASE_SHA: base,
    HEAD_SHA: head,
    MERGE_GROUP_HEAD_REF: "refs/heads/gh-readonly-queue/main/pr-101-abcdef1",
    GITHUB_REPOSITORY: "Resolay/resolay",
    GITHUB_TOKEN: "test-token",
    GITHUB_API_URL: badApi.url,
  });
  expect(badBodyResult.status).toBe(1);
  expect(badBodyResult.stderr).toContain(
    "pull request #101 body:   co-authored-by: Pair <pair@example.com>",
  );

  const errorApi = await startPullApiServer({ "101": { status: 503 } });
  const apiErrorResult = await runCheck(repo.dir, {
    EVENT_NAME: "merge_group",
    BASE_SHA: base,
    HEAD_SHA: head,
    MERGE_GROUP_HEAD_REF: "refs/heads/gh-readonly-queue/main/pr-101-abcdef1",
    GITHUB_REPOSITORY: "Resolay/resolay",
    GITHUB_TOKEN: "test-token",
    GITHUB_API_URL: errorApi.url,
  });
  expect(apiErrorResult.status).toBe(1);
  expect(apiErrorResult.stderr).toContain("HTTP 503");

  const badCommitHead = repo.commit(
    "c.txt",
    "bad\n",
    "Bad change\n\nCo-authored-by: Pair <pair@example.com>",
  );
  const badCommitResult = await runCheck(repo.dir, {
    EVENT_NAME: "merge_group",
    BASE_SHA: base,
    HEAD_SHA: badCommitHead,
    MERGE_GROUP_HEAD_REF: "refs/heads/gh-readonly-queue/main/pr-101-abcdef1",
    GITHUB_REPOSITORY: "Resolay/resolay",
    GITHUB_TOKEN: "test-token",
    GITHUB_API_URL: api.url,
  });
  expect(badCommitResult.status).toBe(1);
  expect(badCommitResult.stderr).toContain(
    `commit ${badCommitHead}: Co-authored-by: Pair <pair@example.com>`,
  );
});

test.each([
  {
    name: "missing GITHUB_TOKEN on pull_request",
    env: (base: string, head: string) => ({
      EVENT_NAME: "pull_request",
      BASE_SHA: base,
      HEAD_SHA: head,
      PR_NUMBER: "1",
      GITHUB_REPOSITORY: "Resolay/resolay",
    }),
    expected: "GITHUB_TOKEN",
  },
  {
    name: "missing GITHUB_REPOSITORY on pull_request",
    env: (base: string, head: string) => ({
      EVENT_NAME: "pull_request",
      BASE_SHA: base,
      HEAD_SHA: head,
      PR_NUMBER: "1",
      GITHUB_TOKEN: "test-token",
    }),
    expected: "GITHUB_REPOSITORY",
  },
  {
    name: "missing PR_NUMBER on pull_request",
    env: (base: string, head: string) => ({
      EVENT_NAME: "pull_request",
      BASE_SHA: base,
      HEAD_SHA: head,
      GITHUB_REPOSITORY: "Resolay/resolay",
      GITHUB_TOKEN: "test-token",
    }),
    expected: "PR_NUMBER",
  },
  {
    name: "missing MERGE_GROUP_HEAD_REF on merge_group",
    env: (base: string, head: string) => ({
      EVENT_NAME: "merge_group",
      BASE_SHA: base,
      HEAD_SHA: head,
      GITHUB_REPOSITORY: "Resolay/resolay",
      GITHUB_TOKEN: "test-token",
    }),
    expected: "MERGE_GROUP_HEAD_REF",
  },
  {
    name: "unparseable MERGE_GROUP_HEAD_REF on merge_group",
    env: (base: string, head: string) => ({
      EVENT_NAME: "merge_group",
      BASE_SHA: base,
      HEAD_SHA: head,
      MERGE_GROUP_HEAD_REF: "refs/heads/main",
      GITHUB_REPOSITORY: "Resolay/resolay",
      GITHUB_TOKEN: "test-token",
    }),
    expected: "MERGE_GROUP_HEAD_REF",
  },
])("fails loudly on $name", async ({ env, expected }) => {
  const repo = createTempRepo();
  const base = repo.commit("a.txt", "base\n", "Base commit");
  const head = repo.commit("b.txt", "change\n", "Clean commit");

  const result = await runCheck(repo.dir, env(base, head));

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(expected);
});

test.each(["push", "workflow_dispatch", "schedule"])(
  "exits cleanly on %s events without PR or merge_group SHAs",
  async (eventName) => {
    const repo = createTempRepo();
    const result = await runCheck(repo.dir, {
      EVENT_NAME: eventName,
      BASE_SHA: "",
      HEAD_SHA: "",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  },
);
