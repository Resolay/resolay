#!/usr/bin/env bash
set -euo pipefail
context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
printf 'FROM %s\n' "$1" > "$context/Dockerfile"
"$(dirname "$0")/ci-download.sh" docker buildx build --platform "$3" --provenance=false \
  --output "type=oci,tar=false,dest=$2,name=base:local" "$context"
