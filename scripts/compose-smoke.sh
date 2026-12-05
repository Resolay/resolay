#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../docker"
export POSTGRES_PASSWORD="smoke-$RANDOM-$RANDOM"
compose=(docker compose --project-name resolay-smoke)
base=http://localhost:3000
cookies=$(mktemp)

cleanup() {
  "${compose[@]}" logs resolay || true
  "${compose[@]}" down --volumes || true
  rm -f "$cookies"
}
trap cleanup EXIT

"${compose[@]}" up --detach --no-build --wait --wait-timeout 120

readiness=$(curl --silent --show-error --fail "$base/readyz")
echo "readyz: $readiness"
test "$readiness" = '{"status":"ready"}'

setup_url=$("${compose[@]}" logs --no-log-prefix resolay | grep --only-matching --max-count=1 'Setup: .*' | cut -d' ' -f2)
echo "printed setup URL: ${setup_url%%#*}#token=…"
token=${setup_url#*#token=}

curl --silent --show-error --fail --cookie-jar "$cookies" \
  --header 'content-type: application/json' \
  --data "{\"token\":\"$token\",\"workspaceName\":\"Smoke\",\"admin\":{\"email\":\"admin@example.com\",\"handle\":\"admin\",\"displayName\":\"Admin\",\"password\":\"smoke-test-password\"}}" \
  "$base/api/v1/setup" >/dev/null

me=$(curl --silent --show-error --fail --cookie "$cookies" "$base/api/v1/me")
echo "me: $me"
grep --quiet '"breakGlass":true' <<<"$me"

"${compose[@]}" exec -T resolay resolay-server admin set-policy --local-login all
