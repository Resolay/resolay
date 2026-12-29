import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { parse } from "yaml";
import { requireNoEarlierImagePush } from "./release-candidate-history.ts";
import { releaseNotes, withReleaseImage } from "./release-image-notes.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const identity =
  "https://github.com/Resolay/resolay/.github/workflows/release.yml@refs/tags/v0.4.0";
const image = "ghcr.io/resolay/resolay:0.4.0";
const digest = `sha256:${"a".repeat(64)}`;
const releaseWorkflow = parse(
  readFileSync(join(root, ".github/workflows/release.yml"), "utf8"),
) as {
  jobs: Record<string, { steps?: { name?: string; run?: string }[] }>;
};
const releaseTagCheck = (() => {
  const command = Object.values(releaseWorkflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .find(
      (step) =>
        step.name ===
        "The version tag names the signed digest and verifies with the documented command",
    )?.run;
  if (command === undefined) throw new Error("Release digest check is missing");
  return command;
})();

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

function runSource(
  source: string,
  commands: Record<string, string>,
  env: Record<string, string> = {},
) {
  const bin = mkdtempSync(join(tmpdir(), "resolay-release-source-"));
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", source],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` },
    },
  );
  return { status: result.status, stdout: result.stdout.trim() };
}

function callsPath(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), `${prefix}-`));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "calls");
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

test("a tag with an embedded refs/tags prefix does not outrank a release", () => {
  expect(
    highestReleaseTag("v0.3.0", ["v0.3.0", "archive/refs/tags/v0.99.0"]),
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

test("a failed remote tag lookup stops the pipeline even if it prints a matching tag", () => {
  const result = run(
    "highest-release-tag.sh",
    [],
    { git: "printf '0000\\trefs/tags/v0.4.0\\n'\nexit 23" },
    { GITHUB_REF_NAME: "v0.4.0" },
  );
  expect(result.status).toBe(23);
});

function publishedReleaseDigest(docker: string, cosign: string) {
  return run("published-release-digest.sh", [image, identity], {
    docker,
    cosign,
  });
}

function releaseTagDigest(docker: string, env: Record<string, string>) {
  return runSource(
    releaseTagCheck,
    {
      docker,
      cosign: 'echo "$*" >> "$COSIGN_CALLS"',
      sleep: ":",
    },
    { IMAGE: image, DIGEST: digest, IDENTITY: identity, ...env },
  );
}

test("release registry reads retry network errors and reject wrong answers", () => {
  const retryCalls = callsPath("resolay-release-tag-calls");
  const retryCosignCalls = callsPath("resolay-release-tag-cosign");
  expect(
    releaseTagDigest(
      `echo inspect >> "$CALLS"
      if [ ! -e "$CALLS.failed" ]; then
        touch "$CALLS.failed"
        echo 'ERROR: unexpected status 503' >&2
        exit 1
      fi
      echo "$DIGEST"`,
      { CALLS: retryCalls, COSIGN_CALLS: retryCosignCalls },
    ).status,
  ).toBe(0);
  expect(readFileSync(retryCalls, "utf8").trim().split("\n")).toEqual([
    "inspect",
    "inspect",
  ]);
  expect(readFileSync(retryCosignCalls, "utf8")).toContain(`verify ${image}`);

  const permanentCalls = callsPath("resolay-release-tag-calls");
  const permanentCosignCalls = callsPath("resolay-release-tag-cosign");
  expect(
    releaseTagDigest(
      `echo inspect >> "$CALLS"
      echo 'ERROR: unexpected status 503' >&2
      exit 1`,
      { CALLS: permanentCalls, COSIGN_CALLS: permanentCosignCalls },
    ).status,
  ).toBe(1);
  expect(readFileSync(permanentCalls, "utf8").trim().split("\n")).toHaveLength(
    4,
  );
  expect(() => readFileSync(permanentCosignCalls, "utf8")).toThrow();

  const emptyCalls = callsPath("resolay-release-tag-calls");
  const emptyCosignCalls = callsPath("resolay-release-tag-cosign");
  expect(
    releaseTagDigest(`echo inspect >> "$CALLS"`, {
      CALLS: emptyCalls,
      COSIGN_CALLS: emptyCosignCalls,
    }).status,
  ).toBe(1);
  expect(readFileSync(emptyCalls, "utf8").trim()).toBe("inspect");
  expect(() => readFileSync(emptyCosignCalls, "utf8")).toThrow();

  const differentCalls = callsPath("resolay-release-tag-calls");
  const differentCosignCalls = callsPath("resolay-release-tag-cosign");
  expect(
    releaseTagDigest(
      `echo inspect >> "$CALLS"\necho sha256:${"b".repeat(64)}`,
      { CALLS: differentCalls, COSIGN_CALLS: differentCosignCalls },
    ).status,
  ).toBe(1);
  expect(readFileSync(differentCalls, "utf8").trim()).toBe("inspect");
  expect(() => readFileSync(differentCosignCalls, "utf8")).toThrow();

  const missingCalls = callsPath("resolay-release-tag-calls");
  expect(
    releaseTagDigest(
      `echo inspect >> "$CALLS"
      echo 'ERROR: ${image}: not found' >&2
      exit 1`,
      {
        CALLS: missingCalls,
        COSIGN_CALLS: callsPath("resolay-release-tag-cosign"),
      },
    ).status,
  ).toBe(1);
  expect(readFileSync(missingCalls, "utf8").trim()).toBe("inspect");
});

test("a version that is not published yet has no digest to reuse", () => {
  expect(
    publishedReleaseDigest(
      `printf '\\nERROR: %s: not found\\n \\n' "${image}" >&2; exit 1`,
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

function expectRegistryRetries(error: string) {
  const directory = mkdtempSync(join(tmpdir(), "resolay-registry-calls-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const calls = join(directory, "calls");
  const result = run(
    "published-release-digest.sh",
    [image, identity],
    {
      docker: `echo inspect >> "$CALLS"\n${error}\nexit 1`,
      cosign: 'echo cosign >> "$CALLS"',
      sleep: 'echo "sleep $*" >> "$CALLS"',
    },
    { CALLS: calls },
  );
  expect(result).toEqual({ status: 1, stdout: "" });
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
    "inspect",
    "sleep 1",
    "inspect",
    "sleep 2",
    "inspect",
    "sleep 3",
    "inspect",
  ]);
}

test("a registry error is not taken for an unpublished version", () => {
  expectRegistryRetries('echo "ERROR: unexpected status 503" >&2');
});

test("a registry error before the exact missing-tag message stops the release", () => {
  expectRegistryRetries(`echo "ERROR: unexpected status 503" >&2
echo "ERROR: ${image}: not found" >&2`);
});

const verifySection = "## Verify\n\nVerify the image with cosign.";
const imageBlock = `<!-- resolay-release-image:start -->\n## Image\n\n    ${image}@${digest}\n\n${verifySection}\n<!-- resolay-release-image:end -->`;

test("the generated image and verify block is appended to a body without markers", () => {
  const existing = "Release notes\n\n## Image\n\nMaintainer notes\n";
  expect(withReleaseImage(existing, image, digest, verifySection)).toBe(
    `${existing}\n${imageBlock}\n`,
  );
});

test("publishing again keeps maintainer text before and after the generated block", () => {
  const before = "Release notes\r\n\r\n";
  const after = "\r\n\r\n## Maintainer notes\r\n\r\nKeep this text.\r\n";
  const oldBlock =
    "<!-- resolay-release-image:start -->\r\n## Image\r\n\r\nOld image\r\n\r\n## Verify\r\n\r\nOld verify instructions\r\n<!-- resolay-release-image:end -->";
  expect(
    withReleaseImage(
      `${before}${oldBlock}${after}`,
      image,
      digest,
      verifySection,
    ),
  ).toBe(`${before}${imageBlock}${after}`);
});

test("release notes can still be read from a pre-marker body with a trailing image section", () => {
  const existing =
    "Release notes\r\n\r\n## Image\r\n\r\nOld image\r\n\r\n## Verify";
  expect(releaseNotes(existing)).toBe("Release notes");
});

test("a malformed digest cannot be put in the release notes", () => {
  expect(() => withReleaseImage("", image, "invalid", verifySection)).toThrow(
    "Invalid digest",
  );
});

const buildStep = "Build and push the release candidate by digest";

test("a re-run without a candidate refuses to build if any earlier publish attempt pushed an image", async () => {
  const listJobs = async (attempt: number) => [
    {
      name: "publish",
      conclusion: "failure",
      steps: [
        { name: buildStep, conclusion: attempt === 1 ? "success" : "skipped" },
      ],
    },
  ];
  await expect(requireNoEarlierImagePush(3, listJobs)).rejects.toThrow(
    "Attempt 1 pushed an image and its candidate record is unavailable. Release the next patch version.",
  );
});

test("a re-run without a candidate can build if earlier attempts failed before the publish build", async () => {
  const listJobs = vi.fn(async (attempt: number) =>
    attempt === 1
      ? [
          {
            name: "verify",
            steps: [{ name: buildStep, conclusion: "success" }],
          },
        ]
      : [
          {
            name: "publish",
            steps: [{ name: buildStep, conclusion: "skipped" }],
          },
        ],
  );
  await expect(requireNoEarlierImagePush(3, listJobs)).resolves.toBeUndefined();
  expect(listJobs.mock.calls).toEqual([[1], [2]]);
});

test("a re-run without a candidate refuses to build if earlier job history cannot be read", async () => {
  const listJobs = async () => {
    throw new Error("GitHub Actions returned HTTP 503");
  };
  await expect(requireNoEarlierImagePush(2, listJobs)).rejects.toThrow(
    "Could not read release job history for attempt 1. Release the next patch version.",
  );
});

const candidate = `ghcr.io/resolay/resolay@${digest}`;

function signReleaseCandidate(
  docker: string,
  cosign: string,
  env: Record<string, string> = {},
) {
  return run(
    "sign-release-candidate.sh",
    [candidate, identity],
    {
      docker,
      cosign,
      sleep: ":",
    },
    env,
  );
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

test("a candidate is signed at the recorded digest when verification fails with multi-line output", () => {
  expect(
    signReleaseCandidate(
      `echo ${digest}`,
      `if [[ $1 == verify ]]; then
        echo 'Error: no signatures found' >&2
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

test("candidate registry reads retry network errors and reject wrong answers", () => {
  const retryCalls = callsPath("resolay-sign-candidate-calls");
  const result = signReleaseCandidate(
    `echo inspect >> "$CALLS"
    if [ ! -e "$CALLS.failed" ]; then
      touch "$CALLS.failed"
      echo 'ERROR: unexpected status 503' >&2
      exit 1
    fi
    echo ${digest}`,
    `[[ $1 == verify ]]`,
    { CALLS: retryCalls },
  );
  expect(result).toEqual({
    status: 0,
    stdout: `${candidate} is already signed by this workflow`,
  });
  expect(readFileSync(retryCalls, "utf8").trim().split("\n")).toEqual([
    "inspect",
    "inspect",
  ]);

  const permanentCalls = callsPath("resolay-sign-candidate-calls");
  expect(
    signReleaseCandidate(
      `echo inspect >> "$CALLS"
    echo 'ERROR: unexpected status 503' >&2
    exit 1`,
      'echo "called cosign"',
      { CALLS: permanentCalls },
    ),
  ).toEqual({ status: 1, stdout: "" });
  expect(readFileSync(permanentCalls, "utf8").trim().split("\n")).toHaveLength(
    4,
  );

  expect(signReleaseCandidate(":", 'echo "called cosign"')).toEqual({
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

const sourceCommit = "e0ba4250123456789012345678901234567890123";
const buildConfig = { llbDefinition: [{ id: "step0" }] };
const provenanceV02 = {
  invocation: {
    configSource: {
      uri: "https://github.com/Resolay/resolay.git",
      digest: { sha1: sourceCommit },
      entryPoint: "docker/Dockerfile",
    },
  },
  buildConfig,
};
const provenanceV1 = {
  buildDefinition: {
    externalParameters: {
      configSource: {
        uri: "https://github.com/Resolay/resolay.git",
        digest: { sha1: sourceCommit },
        path: "docker/Dockerfile",
      },
    },
    internalParameters: { buildConfig },
  },
};

const attestationsDocker = `[[ $4 == '${candidate}' ]] || exit 1
case "$6" in
  *.SBOM*linux/amd64*|*.SBOM*linux/arm64*) echo "$SBOM" ;;
  *.Provenance*linux/amd64*) echo "$AMD64_PROVENANCE" ;;
  *.Provenance*linux/arm64*) echo "$ARM64_PROVENANCE" ;;
  *) exit 1 ;;
esac`;

function imageAttestations(
  arm64Provenance: object,
  docker = attestationsDocker,
  env: Record<string, string> = {},
) {
  const sbom = { spdxVersion: "SPDX-2.3", packages: [{ name: "resolay" }] };
  return run(
    "image-attestations.sh",
    [candidate, sourceCommit],
    { docker, sleep: ":" },
    {
      SBOM: JSON.stringify(sbom),
      AMD64_PROVENANCE: JSON.stringify(provenanceV02),
      ARM64_PROVENANCE: JSON.stringify(arm64Provenance),
      ...env,
    },
  );
}

test("both platforms pass when their max-mode provenance names the release commit", () => {
  expect(imageAttestations(provenanceV1)).toEqual({
    status: 0,
    stdout: [
      "linux/amd64: SBOM SPDX-2.3 with 1 packages",
      "linux/amd64: max-mode provenance with 1 build steps",
      "linux/arm64: SBOM SPDX-2.3 with 1 packages",
      "linux/arm64: max-mode provenance with 1 build steps",
    ].join("\n"),
  });
});

test("image attestation reads retry network errors and reject wrong answers", () => {
  const retryCalls = callsPath("resolay-image-attestation-calls");
  const result = imageAttestations(
    provenanceV1,
    `echo inspect >> "$CALLS"
    if [ ! -e "$CALLS.failed" ]; then
      touch "$CALLS.failed"
      echo 'ERROR: unexpected status 503' >&2
      exit 1
    fi
    ${attestationsDocker}`,
    { CALLS: retryCalls },
  );
  expect(result.status).toBe(0);
  expect(readFileSync(retryCalls, "utf8").trim().split("\n")).toHaveLength(5);

  const permanentCalls = callsPath("resolay-image-attestation-calls");
  const permanent = imageAttestations(
    provenanceV1,
    `echo inspect >> "$CALLS"
    echo 'ERROR: unexpected status 503' >&2
    exit 1`,
    { CALLS: permanentCalls },
  );
  expect(permanent.status).toBe(1);
  expect(readFileSync(permanentCalls, "utf8").trim().split("\n")).toHaveLength(
    4,
  );

  const missingCalls = callsPath("resolay-image-attestation-calls");
  const missing = imageAttestations(
    provenanceV1,
    `echo inspect >> "$CALLS"
    echo 'ERROR: ${candidate}: not found' >&2
    exit 1`,
    { CALLS: missingCalls },
  );
  expect(missing.status).toBe(1);
  expect(readFileSync(missingCalls, "utf8").trim()).toBe("inspect");

  const emptyCalls = callsPath("resolay-image-attestation-calls");
  const empty = imageAttestations(provenanceV1, `echo inspect >> "$CALLS"`, {
    CALLS: emptyCalls,
  });
  expect(empty.status).toBe(1);
  expect(readFileSync(emptyCalls, "utf8").trim().split("\n")).toEqual([
    "inspect",
    "inspect",
  ]);
});

test("a different source commit for one platform stops the release", () => {
  const arm64 = structuredClone(provenanceV1);
  arm64.buildDefinition.externalParameters.configSource.digest.sha1 =
    "b".repeat(40);
  const result = imageAttestations(arm64);
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("linux/amd64: max-mode provenance");
  expect(result.stdout).not.toContain("linux/arm64: max-mode provenance");
});

test("a git material cannot stand in for a missing source commit", () => {
  const result = imageAttestations({
    buildConfig,
    materials: [provenanceV02.invocation.configSource],
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("linux/amd64: max-mode provenance");
  expect(result.stdout).not.toContain("linux/arm64: max-mode provenance");
});
