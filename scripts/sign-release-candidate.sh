#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <image>@<digest> <certificate identity>" >&2
  exit 2
fi
candidate=$1
identity=$2
digest=${candidate##*@}

actual=$(docker buildx imagetools inspect "$candidate" --format '{{ .Manifest.Digest }}')
if [ "$actual" != "$digest" ]; then
  echo "::error::$candidate resolved to $actual" >&2
  exit 1
fi

if verification=$(cosign verify "$candidate" \
  --certificate-identity "$identity" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com 2>&1); then
  echo "$candidate is already signed by this workflow"
elif grep --quiet --fixed-strings --line-regexp 'error during command execution: no signatures found' <<<"$verification"; then
  cosign sign --yes "$candidate"
else
  echo "$verification" >&2
  exit 1
fi
