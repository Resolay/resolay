import { execFileSync } from "node:child_process";

const coAuthoredByLine = /^\s*co-authored-by:/i;
const commitSha = /^[0-9a-f]{7,64}$/i;
const pullNumberPattern = /^\d+$/;
const mergeGroupPrPattern = /\bpr-(\d+)-/;

function readCommits(baseSha: string, headSha: string) {
  if (!commitSha.test(baseSha) || !commitSha.test(headSha)) {
    throw new Error(
      `Invalid commit range: base=${JSON.stringify(baseSha)} head=${JSON.stringify(headSha)}`,
    );
  }
  const log = execFileSync(
    "git",
    ["log", "--format=%H%x1f%B%x1e", `${baseSha}..${headSha}`],
    { encoding: "utf8" },
  );
  return log.split("\x1e").flatMap((record) => {
    const sep = record.indexOf("\x1f");
    if (sep === -1) return [];
    return [{ sha: record.slice(0, sep).trim(), msg: record.slice(sep + 1) }];
  });
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function resolvePullNumber(
  event: "pull_request" | "merge_group",
  env: NodeJS.ProcessEnv,
): string {
  if (event === "pull_request") {
    const pr = requiredEnv(env, "PR_NUMBER");
    if (!pullNumberPattern.test(pr)) {
      throw new Error(`Invalid pull request number: ${JSON.stringify(pr)}`);
    }
    return pr;
  }
  const headRef = requiredEnv(env, "MERGE_GROUP_HEAD_REF");
  const match = mergeGroupPrPattern.exec(headRef);
  if (!match?.[1]) {
    throw new Error(
      `Cannot extract pull request number from MERGE_GROUP_HEAD_REF: ${JSON.stringify(headRef)}`,
    );
  }
  return match[1];
}

async function fetchPullBody(
  apiUrl: string,
  repo: string,
  token: string,
  pr: string,
): Promise<string> {
  const res = await fetch(`${apiUrl}/repos/${repo}/pulls/${pr}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch pull request #${pr}: HTTP ${res.status}`);
  }
  const { body } = (await res.json()) as { body?: unknown };
  if (body != null && typeof body !== "string") {
    throw new Error(`Unexpected body type for pull request #${pr}`);
  }
  return body ?? "";
}

async function main(): Promise<void> {
  const env = process.env;
  const event = env.EVENT_NAME ?? "";
  if (event !== "pull_request" && event !== "merge_group") return;

  const commits = readCommits(env.BASE_SHA ?? "", env.HEAD_SHA ?? "");
  const violations: string[] = [];
  const check = (label: string, text: string) => {
    for (const line of text.split(/\r?\n/)) {
      if (coAuthoredByLine.test(line)) violations.push(`${label}: ${line}`);
    }
  };
  for (const { sha, msg } of commits) check(`commit ${sha}`, msg);

  const apiUrl = (env.GITHUB_API_URL || "https://api.github.com").replace(
    /\/$/,
    "",
  );
  const repo = requiredEnv(env, "GITHUB_REPOSITORY");
  const token = requiredEnv(env, "GITHUB_TOKEN");
  const pr = resolvePullNumber(event, env);
  check(
    `pull request #${pr} body`,
    await fetchPullBody(apiUrl, repo, token, pr),
  );

  if (violations.length === 0) return;
  process.stderr.write(
    `${violations.join("\n")}\n\nCo-authored-by lines are not allowed in commit messages or pull request bodies.\n`,
  );
  process.exitCode = 1;
}

if (import.meta.main) await main();
