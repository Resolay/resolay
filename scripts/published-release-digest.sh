#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <image>:<version> <certificate identity>" >&2
  exit 2
fi
image=$1
identity=$2

inspect_errors=$(mktemp)
trap 'rm -f "$inspect_errors"' EXIT

if ! digest=$("$(dirname "$0")/ci-download.sh" docker buildx imagetools inspect "$image" --format '{{ .Manifest.Digest }}' 2>"$inspect_errors"); then
  cat "$inspect_errors" >&2
  if [ "$(awk '/^Download attempt [0-9]+ failed[.] Trying again[.]$/ { message=""; next } !/^Download failed:/ && NF { message=message $0 "\n" } END { printf "%s", message }' "$inspect_errors")" = "ERROR: $image: not found" ]; then
    echo "$image is not published yet" >&2
    exit 0
  fi
  echo "::error::could not read $image from the registry" >&2
  exit 1
fi
cat "$inspect_errors" >&2

if [[ ! $digest =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::the registry returned an invalid digest for $image" >&2
  exit 1
fi

if ! cosign verify "${image%:*}@$digest" \
  --certificate-identity "$identity" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com >/dev/null; then
  echo "::error::cosign could not verify the signature for $image at $digest with this release's certificate identity. See RELEASING.md for recovery." >&2
  exit 1
fi

echo "$image is already published and signed as $digest" >&2
echo "$digest"
