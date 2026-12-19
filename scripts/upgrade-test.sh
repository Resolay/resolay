#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
: "${UPGRADE_IMAGE_UNDER_TEST:?Set UPGRADE_IMAGE_UNDER_TEST to the local image built from this commit.}"
release_repository=ghcr.io/resolay/resolay
compose=(docker compose --project-name resolay-upgrade
  --file "$root/docker/compose.yaml" --file "$root/docker/compose.upgrade.yaml")

random_hex() {
  head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
}

export RESOLAY_PUBLIC_URL=http://localhost:3000
export RESOLAY_EGRESS_ALLOW=host.docker.internal
export UPGRADE_IMAGE=$UPGRADE_IMAGE_UNDER_TEST
export POSTGRES_PASSWORD RESOLAY_SECRET_KEY RESOLAY_SETUP_TOKEN
POSTGRES_PASSWORD=$(random_hex 16)

work=$(mktemp -d)
remove_stack() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    "${compose[@]}" logs --no-color resolay || true
  fi
  "${compose[@]}" down --volumes || true
  rm -rf "$work"
  exit "$status"
}
trap remove_stack EXIT

run_script() {
  RESOLAY_URL=$RESOLAY_PUBLIC_URL \
    UPGRADE_RECEIVER_URL=http://host.docker.internal:4401/ \
    UPGRADE_MANIFEST=$work/manifest.json \
    node --conditions=@resolay/source "scripts/$1"
}

server_version() {
  "${compose[@]}" exec -T resolay resolay-server version
}

wait_until_postgres_accepts_tcp() {
  local attempt
  for attempt in $(seq 1 60); do
    if "${compose[@]}" exec -T db pg_isready --quiet --host 127.0.0.1 -U resolay -d resolay; then
      return 0
    fi
    sleep 1
  done
  echo "Postgres did not accept TCP connections within 60 seconds, so its first start never finished." >&2
  return 1
}

upgrade_from() {
  local start_point=$1 started=$SECONDS
  RESOLAY_SECRET_KEY=$(head -c 32 /dev/urandom | base64)
  RESOLAY_SETUP_TOKEN=upgrade-$(random_hex 16)

  echo "Upgrade from $start_point: start $release_repository:$start_point on an empty database and seed it."
  "${compose[@]}" down --volumes
  UPGRADE_IMAGE=$release_repository:$start_point \
    "${compose[@]}" up --detach --no-build --pull missing --wait --wait-timeout 120
  echo "The start point runs Resolay $(server_version)."
  run_script upgrade-seed.ts

  echo "Upgrade from $start_point: dump the database, remove the stack, and restore into a new Postgres volume."
  "${compose[@]}" exec -T db pg_dump -U resolay -Fc resolay > "$work/resolay.dump"
  "${compose[@]}" down --volumes
  "${compose[@]}" up --detach --no-build --wait --wait-timeout 120 db
  wait_until_postgres_accepts_tcp
  "${compose[@]}" exec -T db pg_restore -U resolay -d resolay < "$work/resolay.dump"

  echo "Upgrade from $start_point: start $UPGRADE_IMAGE_UNDER_TEST on the restored database with the same secret key."
  "${compose[@]}" up --detach --no-build --pull never --wait --wait-timeout 180
  local readiness
  readiness=$(curl --silent --show-error --fail "$RESOLAY_PUBLIC_URL/readyz")
  echo "readyz: $readiness"
  test "$readiness" = '{"status":"ready"}'
  echo "The upgraded server runs Resolay $(server_version)."
  run_script upgrade-check.ts

  "${compose[@]}" down --volumes
  echo "Upgrade from $start_point: passed in $((SECONDS - started)) seconds."
}

if [ "$#" -gt 0 ]; then
  start_points=("$@")
else
  listed=$(node scripts/upgrade-start-points.ts)
  mapfile -t start_points < <(printf '%s' "$listed")
fi

if [ "${#start_points[@]}" -eq 0 ]; then
  echo "::notice::The upgrade test has no start point: this commit descends from no earlier release."
  exit 0
fi

for start_point in "${start_points[@]}"; do
  upgrade_from "$start_point"
done
echo "upgrade test: passed from ${start_points[*]}"
