import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import {
  publishedReleasesThisCommitDoesNotDescendFrom,
  startPoints,
  tagsWithoutPublishedRelease,
} from "./upgrade-start-points.ts";

const startPointsScript = fileURLToPath(
  new URL("upgrade-start-points.ts", import.meta.url),
);

test("each earlier minor starts from its newest patch release", () => {
  expect(
    startPoints(["v0.1.0", "v0.1.2", "v0.1.1", "v0.2.0", "v0.2.1"], []),
  ).toEqual(["0.1.2", "0.2.1"]);
});

test("a tag on the commit under test is no start point, while its older patches and the other minors stay", () => {
  expect(
    startPoints(["v0.1.0", "v0.2.0", "v0.3.0", "v0.3.1"], ["v0.3.1"]),
  ).toEqual(["0.1.0", "0.2.0", "0.3.0"]);
  expect(startPoints(["v0.1.0", "v0.2.0", "v0.3.0"], ["v0.3.0"])).toEqual([
    "0.1.0",
    "0.2.0",
  ]);
});

test("versions compare as numbers, not as text", () => {
  expect(
    startPoints(["v0.10.0", "v0.9.3", "v0.9.10", "v0.2.0", "v1.0.0"], []),
  ).toEqual(["0.2.0", "0.9.10", "0.10.0", "1.0.0"]);
});

test("a repository with no release tags has no start points", () => {
  expect(startPoints([], [])).toEqual([]);
});

test("tag names other than v<major>.<minor>.<patch> are not releases", () => {
  expect(
    startPoints(
      [
        "v0.1.0",
        "v0.2.0-rc.1",
        "0.3.0",
        "v0.4",
        "v0.02.0",
        "v0.5.0.1",
        "release-0.6.0",
        "nightly",
      ],
      [],
    ),
  ).toEqual(["0.1.0"]);
});

function git(cwd: string, args: string[]): void {
  const ran = spawnSync(
    "git",
    [
      "-c",
      "user.name=Upgrade Test",
      "-c",
      "user.email=upgrade-test@example.test",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  );
  expect(ran.status, ran.stderr).toBe(0);
}

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "resolay-start-points-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function repositoryWithReleases(): string {
  const repository = temporaryDirectory();
  git(repository, ["init", "--quiet"]);
  for (const tag of ["v0.1.0", "v0.1.1", "v0.2.0", "v0.3.0"]) {
    git(repository, ["commit", "--quiet", "--allow-empty", "-m", tag]);
    git(repository, ["tag", tag]);
  }
  return repository;
}

function runStartPoints(cwd: string, env: Record<string, string> = {}) {
  const {
    CI: _ci,
    GITHUB_REPOSITORY: _repository,
    GITHUB_TOKEN: _token,
    ...outsideCi
  } = process.env;
  return spawnSync(process.execPath, [startPointsScript], {
    cwd,
    encoding: "utf8",
    env: { ...outsideCi, ...env },
  });
}

test("a release tag without a published release is no start point", () => {
  expect(
    tagsWithoutPublishedRelease(
      ["v0.1.0", "v0.2.0", "v0.2.1", "nightly"],
      ["v0.1.0", "v0.2.0"],
    ),
  ).toEqual(["v0.2.1"]);
});

test("a checkout without any release tag cannot start from the published releases", () => {
  expect(
    publishedReleasesThisCommitDoesNotDescendFrom(["v0.1.0", "v0.2.0"], []),
  ).toEqual(["v0.1.0", "v0.2.0"]);
});

test("a checkout that lacks one published minor or a newer patch is incomplete, even though other start points remain", () => {
  expect(
    publishedReleasesThisCommitDoesNotDescendFrom(
      ["v0.1.0", "v0.2.0"],
      ["v0.1.0"],
    ),
  ).toEqual(["v0.2.0"]);
  expect(
    publishedReleasesThisCommitDoesNotDescendFrom(
      ["v0.1.0", "v0.1.1", "v0.2.0"],
      ["v0.1.0", "v0.2.0"],
    ),
  ).toEqual(["v0.1.1"]);
});

test("a commit that descends from every published release, or carries its tag, misses none", () => {
  expect(
    publishedReleasesThisCommitDoesNotDescendFrom(
      ["v0.1.0", "v0.2.0"],
      ["v0.1.0", "v0.2.0", "v0.3.0"],
    ),
  ).toEqual([]);
  expect(publishedReleasesThisCommitDoesNotDescendFrom([], [])).toEqual([]);
});

test("in CI the command refuses to list start points without the repository and a token to read its releases", () => {
  const ran = runStartPoints(repositoryWithReleases(), { CI: "true" });

  expect(ran.status).toBe(1);
  expect(ran.stdout).toBe("");
  expect(ran.stderr).toMatch(/GITHUB_REPOSITORY and GITHUB_TOKEN/);
});

test("the command prints one start point per line from the release tags this commit descends from, leaving out the tag on the commit itself", () => {
  const ran = runStartPoints(repositoryWithReleases());

  expect(ran.stderr).toBe("");
  expect(ran.status).toBe(0);
  expect(ran.stdout).toBe("0.1.1\n0.2.0\n");
});

test("the command refuses a shallow clone, where earlier release tags are out of reach, and asks for full history and tags", () => {
  const shallow = join(temporaryDirectory(), "shallow");
  git(tmpdir(), [
    "clone",
    "--quiet",
    "--depth",
    "1",
    `file://${repositoryWithReleases()}`,
    shallow,
  ]);

  const ran = runStartPoints(shallow);

  expect(ran.status).toBe(1);
  expect(ran.stdout).toBe("");
  expect(ran.stderr).toMatch(/full history and the tags/);
});
