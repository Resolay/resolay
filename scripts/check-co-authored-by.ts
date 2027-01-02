import { execFileSync } from "node:child_process";

const coAuthoredByLine = /^\s*co-authored-by:/i;
const commitSha = /^[0-9a-f]{7,64}$/i;

export function findCoAuthoredByLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => coAuthoredByLine.test(line));
}

export function checkCommits(
  baseSha: string,
  headSha: string,
  cwd = process.cwd(),
): string[] {
  if (!commitSha.test(baseSha) || !commitSha.test(headSha)) {
    throw new Error(
      `Invalid commit range: base=${JSON.stringify(baseSha)} head=${JSON.stringify(headSha)}`,
    );
  }
  const log = execFileSync(
    "git",
    ["log", "--format=%H%x1f%B%x1e", `${baseSha}..${headSha}`],
    { cwd, encoding: "utf8" },
  );
  const violations: string[] = [];
  for (const record of log.split("\x1e")) {
    const sep = record.indexOf("\x1f");
    if (sep === -1) continue;
    const sha = record.slice(0, sep).trim();
    const message = record.slice(sep + 1);
    for (const line of findCoAuthoredByLines(message)) {
      violations.push(`commit ${sha}: ${line}`);
    }
  }
  return violations;
}

export function checkEvent(
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
): string[] {
  const eventName = env.EVENT_NAME ?? "";
  if (eventName !== "pull_request" && eventName !== "merge_group") {
    return [];
  }
  const baseSha = env.BASE_SHA ?? "";
  const headSha = env.HEAD_SHA ?? "";
  const violations = checkCommits(baseSha, headSha, cwd);
  if (eventName === "pull_request") {
    for (const line of findCoAuthoredByLines(env.PR_BODY ?? "")) {
      violations.push(`pull request body: ${line}`);
    }
  }
  return violations;
}

function main(): void {
  const violations = checkEvent(process.env);
  if (violations.length === 0) return;
  process.stderr.write(
    `${violations.join("\n")}\n\nCo-authored-by lines are not allowed in commit messages or pull request bodies.\n`,
  );
  process.exitCode = 1;
}

if (import.meta.main) main();
