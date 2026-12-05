#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../docker"
export POSTGRES_PASSWORD="smoke-$RANDOM-$RANDOM"
compose=(docker compose --project-name resolay-smoke)

cleanup() {
  "${compose[@]}" logs resolay || true
  "${compose[@]}" down --volumes || true
}
trap cleanup EXIT

"${compose[@]}" up --detach --no-build --wait --wait-timeout 120

readiness=$(curl --silent --show-error --fail http://localhost:3000/readyz)
echo "readyz: $readiness"
test "$readiness" = '{"status":"ready"}'
