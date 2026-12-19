import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";

const identity =
  "https://github.com/Resolay/resolay/.github/workflows/release.yml@refs/tags/v0.4.0";
const image = "ghcr.io/resolay/resolay:0.4.0";
const digest = `sha256:${"a".repeat(64)}`;

function run(
  script: string,
  args: string[],
  commands: Record<string, string>,
  env: Record<string, string> = {},
) {
  const bin = mkdtempSync(join(tmpdir(), "resolay-release-scripts-"));
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const result = spawnSync(
    fileURLToPath(new URL(script, import.meta.url)),
    args,
    {
      encoding: "utf8",
      env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` },
    },
  );
  return { status: result.status, stdout: result.stdout.trim() };
}

function highestReleaseTag(tag: string, remoteTags: string[]) {
  const lines = remoteTags.map((name) => `0000\trefs/tags/${name}`).join("\n");
  return run(
    "highest-release-tag.sh",
    [],
    { git: `cat <<'TAGS'\n${lines}\nTAGS` },
    { GITHUB_REF_NAME: tag },
  ).status;
}

test("the highest release tag passes", () => {
  expect(highestReleaseTag("v0.10.0", ["v0.2.0", "v0.10.0", "v0.9.3"])).toBe(0);
});

test("a release tag below the highest is refused", () => {
  expect(highestReleaseTag("v0.9.3", ["v0.2.0", "v0.10.0", "v0.9.3"])).toBe(1);
});

test("a tag that is not on the remote is refused", () => {
  expect(highestReleaseTag("v0.11.0", ["v0.2.0", "v0.10.0"])).toBe(1);
});

test("a tag that is not a plain v0.Y.Z version does not outrank a release", () => {
  expect(
    highestReleaseTag("v0.3.0", ["v0.3.0", "v0.99.0-rc1", "v0.x.y", "v0.4"]),
  ).toBe(0);
});

function publishedReleaseDigest(docker: string, cosign: string) {
  return run("published-release-digest.sh", [image, identity], {
    docker,
    cosign,
  });
}

test("a version that is not published yet has no digest to reuse", () => {
  expect(
    publishedReleaseDigest(
      `echo "ERROR: ${image}: not found" >&2; exit 1`,
      "exit 1",
    ),
  ).toEqual({ status: 0, stdout: "" });
});

test("a published version signed by this workflow for this tag keeps its digest", () => {
  const cosign = `[ "$1 $2 $3 $4" = "verify ghcr.io/resolay/resolay@${digest} --certificate-identity ${identity}" ]`;
  expect(publishedReleaseDigest(`echo ${digest}`, cosign)).toEqual({
    status: 0,
    stdout: digest,
  });
});

test("a published version this workflow did not sign for this tag is refused", () => {
  expect(publishedReleaseDigest(`echo ${digest}`, "exit 1")).toEqual({
    status: 1,
    stdout: "",
  });
});

test("a published tag whose manifest is missing is not taken for an unpublished version", () => {
  expect(
    publishedReleaseDigest(
      `echo "ERROR: ghcr.io/resolay/resolay@${digest}: not found" >&2; exit 1`,
      "exit 0",
    ),
  ).toEqual({ status: 1, stdout: "" });
});

test("a registry error is not taken for an unpublished version", () => {
  expect(
    publishedReleaseDigest(
      'echo "ERROR: unexpected status 503" >&2; exit 1',
      "exit 0",
    ),
  ).toEqual({ status: 1, stdout: "" });
});
