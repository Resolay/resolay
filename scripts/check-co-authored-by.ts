import { execFileSync } from "node:child_process";

const coAuthoredByLine = /^\s*co-authored-by:/i;
const commitSha = /^[0-9a-f]{7,64}$/i;
const pullNumberPattern = /^\d+$/;
const mergeGroupPrPattern = /\bpr-(\d+)-/g;
const commitSubjectPrPattern = /(?:Merge pull request #(\d+)\b|\(#(\d+)\))/g;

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

function mergeGroupPullNumbers(
  headRef: string,
  commits: readonly { msg: string }[],
): string[] {
  const numbers = new Set<string>();
  for (const [, pr] of headRef.matchAll(mergeGroupPrPattern))
    if (pr) numbers.add(pr);
  for (const { msg } of commits) {
    const subject = msg.split(/\r?\n/, 1)[0] ?? "";
    for (const [, a, b] of subject.matchAll(commitSubjectPrPattern)) {
      const pr = a ?? b;
      if (pr) numbers.add(pr);
    }
  }
  return [...numbers];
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
  const repo = env.GITHUB_REPOSITORY ?? "";
  const token = env.GITHUB_TOKEN ?? "";
  const fetchPullBody = async (pr: string): Promise<string> => {
    if (!pullNumberPattern.test(pr)) {
      throw new Error(`Invalid pull request number: ${JSON.stringify(pr)}`);
    }
    const res = await fetch(`${apiUrl}/repos/${repo}/pulls/${pr}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) {
      throw new Error(
        `Failed to fetch pull request #${pr}: HTTP ${res.status}`,
      );
    }
    const { body } = (await res.json()) as { body?: unknown };
    if (body != null && typeof body !== "string") {
      throw new Error(`Unexpected body type for pull request #${pr}`);
    }
    return body ?? "";
  };

  if (event === "pull_request") {
    const pr = env.PR_NUMBER ?? "";
    const body =
      token && repo && pr ? await fetchPullBody(pr) : (env.PR_BODY ?? "");
    check(pr ? `pull request #${pr} body` : "pull request body", body);
  } else if (token && repo) {
    for (const pr of mergeGroupPullNumbers(
      env.MERGE_GROUP_HEAD_REF ?? "",
      commits,
    )) {
      check(`pull request #${pr} body`, await fetchPullBody(pr));
    }
  }

  if (violations.length === 0) return;
  process.stderr.write(
    `${violations.join("\n")}\n\nCo-authored-by lines are not allowed in commit messages or pull request bodies.\n`,
  );
  process.exitCode = 1;
}

if (import.meta.main) await main();
