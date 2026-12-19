import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import {
  releaseImageDigest,
  releaseNotes,
  withReleaseImage,
} from "./release-image-notes.ts";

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

test("tags with leading zeros do not outrank a valid release", () => {
  expect(
    highestReleaseTag("v0.3.0", ["v0.3.0", "v0.099.0", "v0.3.09", "v0.3.00"]),
  ).toBe(0);
});

test("zero is a valid minor and patch number", () => {
  expect(highestReleaseTag("v0.0.0", ["v0.0.0", "v0.0.00", "v0.00.0"])).toBe(0);
});

test("a release tag with a leading zero is refused", () => {
  expect(highestReleaseTag("v0.03.0", ["v0.03.0"])).toBe(1);
  expect(highestReleaseTag("v0.3.01", ["v0.3.01"])).toBe(1);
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

test("a rejected manifest stops the release even when the error ends with the tag and not found", () => {
  expect(
    publishedReleaseDigest(
      `echo "ERROR: rejecting 5000000 byte manifest for ${image}: not found" >&2; exit 1`,
      "exit 0",
    ),
  ).toEqual({ status: 1, stdout: "" });
});

test("a malformed published digest stops the release", () => {
  expect(publishedReleaseDigest('echo "sha256:invalid"', "exit 0")).toEqual({
    status: 1,
    stdout: "",
  });
});

test("a registry error is not taken for an unpublished version", () => {
  expect(
    publishedReleaseDigest(
      'echo "ERROR: unexpected status 503" >&2; exit 1',
      "exit 0",
    ),
  ).toEqual({ status: 1, stdout: "" });
});

test("a draft's recorded digest is reused on a later attempt", () => {
  const draft = withReleaseImage("Release notes", image, digest);
  expect(releaseImageDigest(draft, image)).toBe(digest);
  expect(releaseNotes(draft)).toBe("Release notes");
  expect(releaseImageDigest(withReleaseImage("", image, digest), image)).toBe(
    digest,
  );
});

test("a release without a recorded candidate leaves the digest empty for the build", () => {
  expect(releaseImageDigest("", image)).toBe("");
  expect(releaseImageDigest("Release notes", image)).toBe("");
});

test("an invalid recorded candidate stops the release instead of allowing a rebuild", () => {
  expect(() =>
    releaseImageDigest(
      `Release notes\n\n## Image\n\n    ${image}@invalid\n`,
      image,
    ),
  ).toThrow("invalid image reference");
  expect(() => withReleaseImage("", image, "invalid")).toThrow(
    "Invalid digest",
  );
});

const candidate = `ghcr.io/resolay/resolay@${digest}`;

function signReleaseCandidate(docker: string, cosign: string) {
  return run("sign-release-candidate.sh", [candidate, identity], {
    docker,
    cosign,
  });
}

test("a candidate already signed by this workflow is reused without signing again", () => {
  expect(
    signReleaseCandidate(
      `[[ $4 == ${candidate} ]] && echo ${digest}`,
      `[[ $* == 'verify ${candidate} --certificate-identity ${identity} --certificate-oidc-issuer https://token.actions.githubusercontent.com' ]]`,
    ),
  ).toEqual({
    status: 0,
    stdout: `${candidate} is already signed by this workflow`,
  });
});

test("a candidate with no signature is signed at the recorded digest", () => {
  expect(
    signReleaseCandidate(
      `echo ${digest}`,
      `if [[ $1 == verify ]]; then
        echo 'error during command execution: no signatures found' >&2
        exit 10
      fi
      [[ $* == 'sign --yes ${candidate}' ]] && echo 'signed candidate'`,
    ),
  ).toEqual({ status: 0, stdout: "signed candidate" });
});

test("a recorded candidate that is missing from the registry stops the release", () => {
  expect(signReleaseCandidate("exit 1", 'echo "called cosign"')).toEqual({
    status: 1,
    stdout: "",
  });
});

test("a registry response with a different digest stops the release before signing", () => {
  expect(
    signReleaseCandidate(
      `echo sha256:${"b".repeat(64)}`,
      'echo "called cosign"',
    ),
  ).toEqual({ status: 1, stdout: "" });
});

test("a verification error stops the release without signing again", () => {
  expect(
    signReleaseCandidate(
      `echo ${digest}`,
      `if [[ $1 == verify ]]; then
        echo 'error during command execution: unexpected status 503' >&2
        exit 1
      fi
      echo 'called sign'`,
    ),
  ).toEqual({ status: 1, stdout: "" });
});
