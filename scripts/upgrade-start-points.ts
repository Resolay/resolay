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

export function tagsWithoutPublishedRelease(
  releaseTags: readonly string[],
  publishedReleaseTags: readonly string[],
): string[] {
  const published = new Set(publishedReleaseTags);
  return releaseTags.filter(
    (tag) => parseReleaseTag(tag) !== undefined && !published.has(tag),
  );
}

export function earlierReleasesLeftUntested(
  startPointVersions: readonly string[],
  publishedReleaseTags: readonly string[],
  tagsOnThisCommit: readonly string[],
): string[] {
  if (startPointVersions.length > 0) return [];
  const commitUnderTest = new Set(tagsOnThisCommit);
  return publishedReleaseTags.filter(
    (tag) => parseReleaseTag(tag) !== undefined && !commitUnderTest.has(tag),
  );
}

const releasePageSize = 100;

async function publishedReleaseTagsOf(
  repository: string,
  token: string,
): Promise<string[]> {
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const tags: string[] = [];
  for (let page = 1; ; page += 1) {
    const response = await fetch(
      `${api}/repos/${repository}/releases?per_page=${releasePageSize}&page=${page}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
        },
      },
    );
    if (!response.ok) {
      throw new Error(
        `Listing the releases of ${repository} answered ${response.status}.`,
      );
    }
    const releases = (await response.json()) as {
      tag_name: string;
      draft: boolean;
    }[];
    tags.push(
      ...releases.filter(({ draft }) => !draft).map(({ tag_name }) => tag_name),
    );
    if (releases.length < releasePageSize) return tags;
  }
}

function fail(message: string): void {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

async function main(): Promise<void> {
  if (git(["rev-parse", "--is-shallow-repository"])[0] === "true") {
    return fail(
      "This is a shallow clone, so the earlier release tags are not reachable. Fetch the full history and the tags (git fetch --unshallow --tags, or actions/checkout with fetch-depth: 0) and run again.",
    );
  }
  const merged = git(["tag", "--merged", "HEAD"]);
  const onThisCommit = git(["tag", "--points-at", "HEAD"]);
  const { CI, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env;
  if (!GITHUB_REPOSITORY || !GITHUB_TOKEN) {
    if (CI === "true") {
      return fail(
        "In CI, set GITHUB_REPOSITORY and GITHUB_TOKEN, so that only tags with a published release count as start points.",
      );
    }
    for (const version of startPoints(merged, onThisCommit)) {
      process.stdout.write(`${version}\n`);
    }
    return;
  }
  const published = await publishedReleaseTagsOf(
    GITHUB_REPOSITORY,
    GITHUB_TOKEN,
  );
  for (const tag of tagsWithoutPublishedRelease(merged, published)) {
    if (onThisCommit.includes(tag)) continue;
    process.stderr.write(
      `::notice::${tag} has no published release, so the upgrade test does not start from it.\n`,
    );
  }
  const versions = startPoints(
    merged.filter((tag) => published.includes(tag)),
    onThisCommit,
  );
  const untested = earlierReleasesLeftUntested(
    versions,
    published,
    onThisCommit,
  );
  if (CI === "true" && untested.length > 0) {
    return fail(
      `No start point, although ${untested.join(", ")} ${untested.length === 1 ? "is" : "are"} published. The checkout lacks the release tags, or this commit does not descend from them. Fetch the tags (actions/checkout with fetch-depth: 0 and fetch-tags: true) or merge main.`,
    );
  }
  for (const version of versions) process.stdout.write(`${version}\n`);
}

if (import.meta.main) await main();
