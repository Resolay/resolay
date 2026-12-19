import { execFileSync } from "node:child_process";

type Release = { major: number; minor: number; patch: number };

const releaseTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parseReleaseTag(tag: string): Release | undefined {
  const match = releaseTag.exec(tag);
  if (!match) return undefined;
  const [, major, minor, patch] = match;
  return { major: Number(major), minor: Number(minor), patch: Number(patch) };
}

function byVersion(a: Release, b: Release): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function startPoints(
  releaseTags: readonly string[],
  tagsOnThisCommit: readonly string[],
): string[] {
  const commitUnderTest = new Set(tagsOnThisCommit);
  const newestPatchOfEachMinor = new Map<string, Release>();
  for (const tag of releaseTags) {
    const release = commitUnderTest.has(tag) ? undefined : parseReleaseTag(tag);
    if (!release) continue;
    const minor = `${release.major}.${release.minor}`;
    const newest = newestPatchOfEachMinor.get(minor);
    if (!newest || release.patch > newest.patch) {
      newestPatchOfEachMinor.set(minor, release);
    }
  }
  return [...newestPatchOfEachMinor.values()]
    .sort(byVersion)
    .map(({ major, minor, patch }) => `${major}.${minor}.${patch}`);
}

function git(args: string[]): string[] {
  return execFileSync("git", args, { encoding: "utf8" })
    .split("\n")
    .filter((line) => line !== "");
}

function main(): void {
  if (git(["rev-parse", "--is-shallow-repository"])[0] === "true") {
    process.stderr.write(
      "This is a shallow clone, so the earlier release tags are not reachable. Fetch the full history and the tags (git fetch --unshallow --tags, or actions/checkout with fetch-depth: 0) and run again.\n",
    );
    process.exitCode = 1;
    return;
  }
  const versions = startPoints(
    git(["tag", "--merged", "HEAD"]),
    git(["tag", "--points-at", "HEAD"]),
  );
  for (const version of versions) process.stdout.write(`${version}\n`);
}

if (import.meta.main) main();
