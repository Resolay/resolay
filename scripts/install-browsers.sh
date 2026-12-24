#!/usr/bin/env bash
set -euo pipefail

download_only=$(mktemp)
echo 'APT::Get::Download-Only "true";' > "$download_only"
chmod 644 "$download_only"

download_system_packages() {
  sudo timeout --verbose --signal=KILL "$1" env APT_CONFIG="$download_only" \
    "$(command -v node)" apps/web/node_modules/@playwright/test/cli.js install-deps "${@:2}"
}

if ! download_system_packages 60 "$@"; then
  echo "::warning::The system packages did not download. Trying the runner's next mirror."
  sudo sed -i '/priority:1$/d' /etc/apt/apt-mirrors.txt
  download_system_packages 240 "$@"
fi

pnpm --filter @resolay/web exec playwright install --with-deps "$@"
