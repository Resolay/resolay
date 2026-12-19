#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "usage: $0 <image>" >&2
  exit 2
fi
image=$1

fail() {
  echo "::error::$*" >&2
  exit 1
}

for platform in linux/amd64 linux/arm64; do
  sbom=$(docker buildx imagetools inspect "$image" --format "{{ json (index .SBOM \"$platform\").SPDX }}")
  jq --exit-status '(.spdxVersion | type == "string" and startswith("SPDX-")) and (.packages | type == "array" and length > 0)' <<<"$sbom" >/dev/null \
    || fail "$image has no SPDX SBOM with packages for $platform"
  echo "$platform: SBOM $(jq --raw-output '"\(.spdxVersion) with \(.packages | length) packages"' <<<"$sbom")"

  provenance=$(docker buildx imagetools inspect "$image" --format "{{ json (index .Provenance \"$platform\").SLSA }}")
  jq --exit-status 'type == "object" and length > 0' <<<"$provenance" >/dev/null \
    || fail "$image has no provenance for $platform"
  build_steps=$(jq '(.buildDefinition.internalParameters.buildConfig // .buildConfig).llbDefinition | length' <<<"$provenance")
  [ "$build_steps" -gt 0 ] || fail "the provenance of $image for $platform is not max mode: it records no build steps"
  echo "$platform: max-mode provenance with $build_steps build steps"
done
