#!/usr/bin/env bash
set -euo pipefail

version=v3.1.5
sha256=912502def4baf810eaf36b210a4f51e1da214f9f6d664e2a9a2154cfc67ee0d6

if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "::error::the pinned cosign $version checksum is for linux/amd64, not $(uname -sm)" >&2
  exit 1
fi

bin=${RUNNER_TEMP:?}/cosign-$version
mkdir -p "$bin"
curl --fail --silent --show-error --location --retry 6 --retry-delay 5 --retry-all-errors \
  --output "$bin/cosign" "https://github.com/sigstore/cosign/releases/download/$version/cosign-linux-amd64"
echo "$sha256  $bin/cosign" | sha256sum --check
chmod +x "$bin/cosign"
echo "$bin" >>"${GITHUB_PATH:?}"
"$bin/cosign" version
