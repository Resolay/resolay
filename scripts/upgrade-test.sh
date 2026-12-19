#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
: "${UPGRADE_IMAGE_UNDER_TEST:?Set UPGRADE_IMAGE_UNDER_TEST to the local image built from this commit.}"
release_repository=ghcr.io/resolay/resolay

random_hex() {
  head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
}

free_port() {
  node --eval 'const probe = require("node:net").createServer(); probe.listen(0, () => { console.log(probe.address().port); probe.close(); });'
}

run=resolay-upgrade-${GITHUB_RUN_ID:-local}
project=$run-${GITHUB_RUN_ATTEMPT:-1}-$(random_hex 4)
compose_files=(--file "$root/docker/compose.yaml" --file "$root/docker/compose.upgrade.yaml")
compose=(docker compose --project-name "$project" "${compose_files[@]}")

export UPGRADE_SERVER_PORT
UPGRADE_SERVER_PORT=$(free_port)
receiver_port=$(free_port)
export RESOLAY_PUBLIC_URL=http://localhost:$UPGRADE_SERVER_PORT
export RESOLAY_EGRESS_ALLOW=host.docker.internal
export UPGRADE_IMAGE=$UPGRADE_IMAGE_UNDER_TEST
export POSTGRES_PASSWORD RESOLAY_SECRET_KEY RESOLAY_SETUP_TOKEN
POSTGRES_PASSWORD=$(random_hex 16)
RESOLAY_SECRET_KEY=unused-until-a-start-point-runs
RESOLAY_SETUP_TOKEN=

image_under_test_id=$(docker image inspect --format '{{.Id}}' "$UPGRADE_IMAGE_UNDER_TEST")
version_under_test=$(node --print 'require("./package.json").version')

work=$(mktemp -d)
remove_stack() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    "${compose[@]}" logs --no-color db resolay || true
  fi
  if ! "${compose[@]}" down --volumes; then
    echo "::warning::The upgrade test could not remove its compose project $project. Remove it with: docker compose --project-name $project down --volumes" >&2
  fi
  rm -rf "$work"
  exit "$status"
}
trap remove_stack EXIT

remove_stacks_left_by_killed_attempts_of_this_run() {
  local left
  for left in $(docker compose ls --all --quiet --filter "name=$run-"); do
    echo "Removing the compose project $left, left by an earlier attempt of this run."
    docker compose --project-name "$left" "${compose_files[@]}" down --volumes \
      || echo "::warning::Could not remove the compose project $left." >&2
  done
}

run_script() {
  RESOLAY_URL=$RESOLAY_PUBLIC_URL \
    UPGRADE_RECEIVER_URL=http://host.docker.internal:$receiver_port/ \
    UPGRADE_MANIFEST=$work/manifest.json \
    node --conditions=@resolay/source "scripts/$1"
}

in_db() {
  "${compose[@]}" exec -T db "$@"
}

require_server_version() {
  local expected=$1 running
  running=$("${compose[@]}" exec -T resolay resolay-server version)
  if [ "$running" != "$expected" ]; then
    echo "The server reports Resolay $running, not $expected." >&2
    return 1
  fi
  echo "The server reports Resolay $running."
}

require_image_under_test() {
  local container running_image
  container=$("${compose[@]}" ps --quiet resolay)
  running_image=$(docker inspect --format '{{.Image}}' "$container")
  if [ "$running_image" != "$image_under_test_id" ]; then
    echo "The server runs image $running_image, not $image_under_test_id, which $UPGRADE_IMAGE_UNDER_TEST named when the test started." >&2
    return 1
  fi
  echo "The server runs the image under test, $image_under_test_id."
}

wait_until_postgres_accepts_tcp() {
  local attempt
  for attempt in $(seq 1 60); do
    if in_db pg_isready --quiet --host 127.0.0.1 -U resolay -d resolay; then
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
  docker pull --quiet "$release_repository:$start_point"
  UPGRADE_IMAGE=$release_repository:$start_point \
    "${compose[@]}" up --detach --no-build --pull missing --wait --wait-timeout 120
  require_server_version "$start_point"
  UPGRADE_START_POINT=$start_point run_script upgrade-seed.ts

  echo "Upgrade from $start_point: stop the server, add two identities of one person at one provider, and dump the database."
  "${compose[@]}" stop resolay
  UPGRADE_MANIFEST=$work/manifest.json node --conditions=@resolay/source scripts/upgrade-identity-fixture.ts \
    | in_db psql --set ON_ERROR_STOP=1 --quiet -U resolay -d resolay
  in_db pg_dump -U resolay -Fc resolay > "$work/resolay.dump.partial"
  mv "$work/resolay.dump.partial" "$work/resolay.dump"

  echo "Upgrade from $start_point: remove the stack, restore into a new database on a new Postgres volume, and switch to it."
  "${compose[@]}" down --volumes
  "${compose[@]}" up --detach --no-build --wait --wait-timeout 120 db
  wait_until_postgres_accepts_tcp
  in_db createdb -U resolay resolay_restore
  in_db pg_restore --exit-on-error --single-transaction -U resolay -d resolay_restore < "$work/resolay.dump"
  in_db psql --set ON_ERROR_STOP=1 --quiet -U resolay -d postgres \
    --command 'ALTER DATABASE resolay RENAME TO resolay_before_restore' \
    --command 'ALTER DATABASE resolay_restore RENAME TO resolay'

  echo "Upgrade from $start_point: start $UPGRADE_IMAGE_UNDER_TEST on the restored database with the same secret key."
  "${compose[@]}" up --detach --no-build --pull never --wait --wait-timeout 180
  require_image_under_test
  require_server_version "$version_under_test"
  local readiness
  readiness=$(curl --silent --show-error --fail "$RESOLAY_PUBLIC_URL/readyz")
  echo "readyz: $readiness"
  test "$readiness" = '{"status":"ready"}'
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
  echo "::notice::The upgrade test has no start point: this commit descends from no earlier published release."
  exit 0
fi

remove_stacks_left_by_killed_attempts_of_this_run
for start_point in "${start_points[@]}"; do
  upgrade_from "$start_point"
done
echo "upgrade test: passed from ${start_points[*]}"
