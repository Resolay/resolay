#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "usage: $0 <image>" >&2
  exit 2
fi
image=$1

for platform in linux/amd64 linux/arm64; do
  sbom=$(docker buildx imagetools inspect "$image" --format "{{ json (index .SBOM \"$platform\").SPDX }}")
  packages=$(jq '.packages | length' <<<"$sbom")
  if [ "$packages" -eq 0 ]; then
    echo "::error::$image has no SBOM for $platform" >&2
    exit 1
  fi
  echo "$platform: SBOM $(jq --raw-output .spdxVersion <<<"$sbom") with $packages packages"

  provenance=$(docker buildx imagetools inspect "$image" --format "{{ json (index .Provenance \"$platform\").SLSA }}")
  if ! jq --exit-status 'type == "object" and length > 0' <<<"$provenance" >/dev/null; then
    echo "::error::$image has no provenance for $platform" >&2
    exit 1
  fi
  echo "$platform: provenance with $(jq --raw-output 'keys | join(", ")' <<<"$provenance")"
done
