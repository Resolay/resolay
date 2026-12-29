#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <image>@<digest> <source commit>" >&2
  exit 2
fi
image=$1
commit=$2

for platform in linux/amd64 linux/arm64; do
  sbom=$("$(dirname "$0")/ci-download.sh" docker buildx imagetools inspect "$image" --format "{{ json (index .SBOM \"$platform\").SPDX }}")
  provenance=$("$(dirname "$0")/ci-download.sh" docker buildx imagetools inspect "$image" --format "{{ json (index .Provenance \"$platform\").SLSA }}")
  node --input-type=module - "$image" "$platform" "$commit" 3<<<"$sbom" 4<<<"$provenance" <<'JS'
import { readFileSync, writeSync } from "node:fs";

const [image, platform, commit] = process.argv.slice(2);
const sbom = JSON.parse(readFileSync(3, "utf8"));
const provenance = JSON.parse(readFileSync(4, "utf8"));

function fail(message) {
  writeSync(2, `::error::${message}\n`);
  process.exit(1);
}

if (typeof sbom?.spdxVersion !== "string" || !sbom.spdxVersion.startsWith("SPDX-") ||
    !Array.isArray(sbom.packages) || sbom.packages.length === 0) {
  fail(`${image} has no SPDX SBOM with packages for ${platform}`);
}
writeSync(1, `${platform}: SBOM ${sbom.spdxVersion} with ${sbom.packages.length} packages\n`);

const configSource = provenance?.buildDefinition?.externalParameters?.configSource ??
  provenance?.invocation?.configSource;
if (configSource?.digest?.sha1 !== commit) {
  fail(`the provenance of ${image} for ${platform} does not name source commit ${commit}`);
}

const buildConfig = provenance.buildDefinition?.internalParameters?.buildConfig ?? provenance.buildConfig;
const buildSteps = buildConfig?.llbDefinition;
if (!Array.isArray(buildSteps) || buildSteps.length === 0) {
  fail(`the provenance of ${image} for ${platform} is not max mode: it records no build steps`);
}
writeSync(1, `${platform}: max-mode provenance with ${buildSteps.length} build steps\n`);
JS
done
