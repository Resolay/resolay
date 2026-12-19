#!/usr/bin/env bash
set -euo pipefail

version=v3.1.5
case "$(uname -m)" in
  x86_64)
    binary=cosign-linux-amd64
    sha256=912502def4baf810eaf36b210a4f51e1da214f9f6d664e2a9a2154cfc67ee0d6
    ;;
  aarch64)
    binary=cosign-linux-arm64
    sha256=516893301e9ec0f2594edfcf8f943ec3b3ba96f3aad2b507eff2b71e644e5fca
    ;;
  *)
    echo "::error::no pinned cosign $version checksum for $(uname -m)" >&2
    exit 1
    ;;
esac

bin=${RUNNER_TEMP:?}/cosign-$version
mkdir -p "$bin"
curl --fail --silent --show-error --location --retry 6 --retry-delay 5 --retry-all-errors \
  --output "$bin/cosign" "https://github.com/sigstore/cosign/releases/download/$version/$binary"
echo "$sha256  $bin/cosign" | sha256sum --check
chmod +x "$bin/cosign"
echo "$bin" >>"${GITHUB_PATH:?}"
"$bin/cosign" version
