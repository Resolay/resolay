#!/usr/bin/env bash
set -euo pipefail
status=0
report_check() {
  local pid=$1 name=$2 log=$3
  wait "$pid" || { echo "::error::$name failed"; status=1; }
  echo "::group::$name"
  cat "$log"
  echo "::endgroup::"
}

env -u GITHUB_TOKEN bash -ec '
  scripts/compose-smoke.sh
  bash scripts/agent-e2e.sh
' > "$RUNNER_TEMP/examples.log" 2>&1 &
examples=$!
(
  unset GITHUB_TOKEN
  scripts/image-layout.sh ghcr.io/resolay/resolay:latest resolay:linux-arm64
  arm64=(docker run --rm --platform linux/arm64)
  version=$("${arm64[@]}" resolay:linux-arm64 version)
  echo "version: $version"
  test "$version" = "$(jq --raw-output .version package.json)"
  hash=$("${arm64[@]}" --entrypoint node resolay:linux-arm64 --input-type=module \
    --eval 'import { hash } from "@node-rs/argon2"; console.log(process.arch, await hash("arm64 smoke"));')
  echo "$hash"
  [[ $hash == "arm64 \$argon2id\$"* ]]
) > "$RUNNER_TEMP/image-layout.log" 2>&1 &
layout=$!
bash scripts/agent-outage-and-upgrade.sh || status=1
report_check "$examples" "Compose and agent examples" "$RUNNER_TEMP/examples.log"
report_check "$layout" "Image layout and arm64 smoke test" "$RUNNER_TEMP/image-layout.log"
exit "$status"
