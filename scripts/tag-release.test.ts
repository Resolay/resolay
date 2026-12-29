import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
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

const scripts = fileURLToPath(new URL(".", import.meta.url));
const release = parse(
  readFileSync(join(scripts, "../.github/workflows/release.yml"), "utf8"),
);
const verifyTag = release.jobs.verify.steps.find(
  (step: { run?: string }) => step.run,
).run;

const fakeGh = `#!/usr/bin/env bash
case "$1 $2" in
  "run list") grep --count --line-regexp --fixed-strings -- "refs/tags/$6 $8" "$RELEASE_RUNS" || true ;;
  "workflow run") echo "$5 $(git rev-parse HEAD)" >>"$RELEASE_RUNS" ;;
  *) exit 1 ;;
esac
`;

function repositoryAtVersion(initial: string) {
  const directory = mkdtempSync(join(tmpdir(), "resolay-tag-release-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const origin = join(directory, "origin.git");
  const clone = join(directory, "clone");
  const releaseRuns = join(directory, "release-runs");
  mkdirSync(join(directory, "bin"));
  writeFileSync(join(directory, "bin/gh"), fakeGh);
  chmodSync(join(directory, "bin/gh"), 0o755);
  writeFileSync(releaseRuns, "");
  const run = (command: string, args: string[], env = {}) => {
    const result = spawnSync(command, args, {
      cwd: clone,
      encoding: "utf8",
      env: {
        ...process.env,
        ...env,
        PATH: `${directory}/bin:${process.env.PATH}`,
        RELEASE_RUNS: releaseRuns,
      },
    });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const git = (...args: string[]) => {
    const { status, output } = run("git", args);
    if (status !== 0) throw new Error(output);
    return output.trim();
  };
  mkdirSync(clone);
  git("init", "--quiet", "--bare", origin);
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("remote", "add", "origin", origin);
  const highestTag = "highest-release-tag.sh";
  cpSync(join(scripts, highestTag), join(clone, "scripts", highestTag));
  writeFileSync(
    join(clone, "scripts/verify-release-ci.sh"),
    '#!/usr/bin/env bash\n[[ $GITHUB_SHA == "$(git rev-parse HEAD)" && $CHECKLIST_PASSED == yes ]]\n',
    { mode: 0o755 },
  );
  const commit = (version: string) => {
    writeFileSync(join(clone, "package.json"), JSON.stringify({ version }));
    git("add", ".");
    git("commit", "--quiet", "--allow-empty", `--message=${version}`);
    git("push", "--quiet", "origin", "main");
    return git("rev-parse", "HEAD");
  };
  commit(initial);
  return {
    commit,
    git,
    origin,
    tagRelease(tested: string, checklistPassed = "yes") {
      git("checkout", "--quiet", tested);
      const result = run(join(scripts, "tag-release.sh"), [], {
        CHECKLIST_PASSED: checklistPassed,
        GITHUB_SHA: "workflow-head",
      });
      git("checkout", "--quiet", "main");
      return result;
    },
    verify: (ref: string, sha: string) =>
      run("bash", ["-e", "-c", verifyTag], {
        GITHUB_REF: ref,
        GITHUB_REF_NAME: ref.replace(/^refs\/(tags|heads)\//, ""),
        GITHUB_SHA: sha,
      }),
    tags: () => git("ls-remote", "--tags", "origin").replaceAll("\t", " "),
    releases: () => readFileSync(releaseRuns, "utf8").trim(),
  };
}

test("the commit that changes the version is tagged and released once, whatever was merged after it", () => {
  const repo = repositoryAtVersion("0.5.0");
  const versionCommit = repo.commit("0.6.0");
  repo.commit("0.6.0");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    expect(repo.tagRelease(versionCommit).status).toBe(0);
    expect(repo.tags()).toBe(`${versionCommit} refs/tags/v0.6.0`);
    expect(repo.releases()).toBe(`refs/tags/v0.6.0 ${versionCommit}`);
  }
});

test("a commit that does not change the version gets no tag", () => {
  const repo = repositoryAtVersion("0.6.0");
  expect(repo.tagRelease(repo.commit("0.6.0"), "no").status).toBe(0);
  expect(repo.tags() + repo.releases()).toBe("");
});

test("a version commit with no successful checklist gets no tag or release", () => {
  const repo = repositoryAtVersion("0.5.0");
  expect(repo.tagRelease(repo.commit("0.6.0"), "no").status).toBe(1);
  expect(repo.tags() + repo.releases()).toBe("");
});

test("a version that cannot be released gets no tag", () => {
  const repo = repositoryAtVersion("0.6.0");
  expect(repo.tagRelease(repo.commit("1.0.0")).status).toBe(1);
  expect(repo.tags() + repo.releases()).toBe("");
});

test.each([
  { kind: "annotated", options: ["--annotate", "--message=v0.6.0"] },
  { kind: "lightweight", options: [] },
])(
  "an existing $kind tag is kept, and only released from its own commit",
  ({ options }) => {
    const repo = repositoryAtVersion("0.5.0");
    const versionCommit = repo.commit("0.6.0");
    repo.git("tag", ...options, "v0.6.0");
    repo.git("push", "--quiet", "origin", "v0.6.0");
    const tags = repo.tags();
    repo.commit("0.5.0");
    const elsewhere = repo.tagRelease(repo.commit("0.6.0"));
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.output).toContain(`already points at ${versionCommit}`);
    expect(repo.releases()).toBe("");
    expect(repo.tagRelease(versionCommit).status).toBe(0);
    expect(repo.releases()).toBe(`refs/tags/v0.6.0 ${versionCommit}`);
    expect(repo.tags()).toBe(tags);
  },
);

test("a branch ending with refs/tags/<tag> does not block creating the release tag", () => {
  const repo = repositoryAtVersion("0.5.0");
  const initialCommit = repo.git("rev-parse", "HEAD");
  repo.git(
    "push",
    "--quiet",
    "origin",
    `${initialCommit}:refs/heads/archive/refs/tags/v0.6.0`,
  );
  const versionCommit = repo.commit("0.6.0");
  expect(repo.tagRelease(versionCommit).status).toBe(0);
  expect(repo.tags()).toBe(`${versionCommit} refs/tags/v0.6.0`);
  expect(repo.releases()).toBe(`refs/tags/v0.6.0 ${versionCommit}`);
});

test("a tag that the remote refuses starts no release", () => {
  const repo = repositoryAtVersion("0.5.0");
  const versionCommit = repo.commit("0.6.0");
  writeFileSync(join(repo.origin, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(repo.origin, "hooks/pre-receive"), 0o755);
  const result = repo.tagRelease(versionCommit);
  expect(result.status).toBe(1);
  expect(result.output).toContain(
    `changed a workflow file after ${versionCommit}`,
  );
  expect(repo.releases()).toBe("");
});

test("the release workflow accepts only a tag on the commit that changes the version to it", () => {
  const repo = repositoryAtVersion("0.5.0");
  const versionCommit = repo.commit("0.6.0");
  const later = repo.commit("0.6.0");
  repo.git("push", "--quiet", "origin", `${versionCommit}:refs/tags/v0.6.0`);
  expect(repo.verify("refs/tags/v0.6.0", versionCommit).status).toBe(0);
  expect(repo.verify("refs/heads/v0.6.0", versionCommit).status).toBe(1);
  repo.git("checkout", "--quiet", later);
  const misplaced = repo.verify("refs/tags/v0.6.0", later);
  expect(misplaced.status).toBe(1);
  expect(misplaced.output).toContain("does not change the version to 0.6.0");
});
