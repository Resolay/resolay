#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../docker"
export POSTGRES_PASSWORD="smoke-$RANDOM-$RANDOM"
RESOLAY_SECRET_KEY=$(openssl rand -base64 32)
export RESOLAY_SECRET_KEY
compose=(docker compose --project-name resolay-smoke)
base=http://localhost:3000
cookies=$(mktemp)

cleanup() {
  "${compose[@]}" logs resolay || true
  "${compose[@]}" down --volumes || true
  rm -f "$cookies"
}
trap cleanup EXIT

../scripts/ci-download.sh "${compose[@]}" pull --policy missing db
"${compose[@]}" up --detach --no-build --pull never --wait --wait-timeout 120

readiness=$(curl --silent --show-error --fail "$base/readyz")
echo "readyz: $readiness"
test "$readiness" = '{"status":"ready"}'

home=$(curl --silent --show-error --fail "$base/")
grep --quiet '<div id="root">' <<<"$home"
setup_page=$(curl --silent --show-error --fail "$base/setup")
grep --quiet '<div id="root">' <<<"$setup_page"
echo "web app: / and /setup serve the app"

server_logs=$("${compose[@]}" logs --no-log-prefix resolay)
setup_url=$(grep --only-matching --max-count=1 'Setup: .*' <<<"$server_logs" | cut -d' ' -f2)
echo "printed setup URL: ${setup_url%%#*}#token=…"
token=${setup_url#*#token=}

curl --silent --show-error --fail --cookie-jar "$cookies" \
  --header 'content-type: application/json' \
  --data "{\"token\":\"$token\",\"workspaceName\":\"Smoke\",\"admin\":{\"email\":\"admin@example.com\",\"handle\":\"admin\",\"displayName\":\"Admin\",\"password\":\"smoke-test-password\"}}" \
  "$base/api/v1/setup" >/dev/null

me=$(curl --silent --show-error --fail --cookie "$cookies" "$base/api/v1/me")
echo "me: $me"
grep --quiet '"breakGlass":true' <<<"$me"

events=$(curl --silent --show-error --fail --cookie "$cookies" "$base/api/v1/events?types=actor.created")
echo "events: $events"
grep --quiet '"type":"actor.created"' <<<"$events"

printed=$("${compose[@]}" exec -T resolay resolay-server admin break-glass --email admin@example.com)
link=$(grep --only-matching --max-count=1 'http[^ ]*#token=[^ ]*' <<<"$printed")
echo "printed sign-in link: ${link%%#*}#token=…"
signed_in=$(curl --silent --show-error --fail --header "origin: $base" \
  --header 'content-type: application/json' \
  --data "{\"token\":\"${link#*#token=}\"}" "$base/api/v1/auth/sign-in-link")
grep --quiet '"email":"admin@example.com"' <<<"$signed_in"
