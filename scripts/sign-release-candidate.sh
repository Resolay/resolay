#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <image>@<digest> <certificate identity>" >&2
  exit 2
fi
candidate=$1
identity=$2
digest=${candidate##*@}

actual=$("$(dirname "$0")/ci-download.sh" docker buildx imagetools inspect "$candidate" --format '{{ .Manifest.Digest }}')
if [ "$actual" != "$digest" ]; then
  echo "::error::$candidate resolved to $actual" >&2
  exit 1
fi

if cosign verify "$candidate" \
  --certificate-identity "$identity" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com >/dev/null 2>&1; then
  echo "$candidate is already signed by this workflow"
  exit 0
fi

cosign sign --yes "$candidate"
