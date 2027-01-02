#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
: "${UPGRADE_IMAGE_UNDER_TEST:?Set UPGRADE_IMAGE_UNDER_TEST to the local image built from this commit.}"
release_repository=ghcr.io/resolay/resolay

random_hex() {
  head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
}

if [ "${GITHUB_ACTIONS:-}" = true ]; then
  : "${UPGRADE_IMAGE_UNDER_TEST_ID:?In GitHub Actions, set UPGRADE_IMAGE_UNDER_TEST_ID to the image ID or digest that the build step reported.}"
  run=resolay-upgrade-$GITHUB_RUN_ID
  attempt=$GITHUB_RUN_ATTEMPT
else
  run=resolay-upgrade-local
  attempt=1
fi
compose_files=(--file "$root/docker/compose.yaml" --file "$root/docker/compose.upgrade.yaml")

export RESOLAY_PUBLIC_URL=http://localhost:3000
export RESOLAY_EGRESS_ALLOW=host.docker.internal
export UPGRADE_IMAGE=$UPGRADE_IMAGE_UNDER_TEST
export POSTGRES_PASSWORD RESOLAY_SECRET_KEY RESOLAY_SETUP_TOKEN
POSTGRES_PASSWORD=$(random_hex 16)
RESOLAY_SECRET_KEY=unused-until-a-start-point-runs
RESOLAY_SETUP_TOKEN=

tagged_image_id=$(docker image inspect --format '{{.Id}}' "$UPGRADE_IMAGE_UNDER_TEST")
read -r -a image_ids_under_test <<<"${UPGRADE_IMAGE_UNDER_TEST_ID:-$tagged_image_id}"
version_under_test=$(node --print 'require("./package.json").version')

is_image_under_test() {
  local id
  for id in "${image_ids_under_test[@]}"; do
    if [ "$1" = "$id" ]; then
      return 0
    fi
  done
  return 1
}

if ! is_image_under_test "$tagged_image_id"; then
  echo "$UPGRADE_IMAGE_UNDER_TEST names image $tagged_image_id, not the image that the build reported: ${image_ids_under_test[*]}." >&2
  exit 1
fi

remove_stack() {
  local status=$?
  if [ -n "$pull_pid" ]; then wait "$pull_pid" || status=1; fi
  if [ "$status" -ne 0 ]; then
    "${compose[@]}" logs --no-color db resolay || true
  fi
  if ! "${compose[@]}" down --volumes; then
    echo "::warning::The upgrade test could not remove its compose project $project. Remove it with: docker compose --project-name $project down --volumes" >&2
  fi
  rm -rf "$work"
  exit "$status"
}

is_project_of_an_earlier_attempt_of_this_run() {
  [[ $1 =~ ^$run-([0-9]+)-[0-9a-f]{8}$ ]] && [ "${BASH_REMATCH[1]}" -lt "$attempt" ]
}

remove_stacks_left_by_earlier_attempts_of_this_run() {
  if [ "${GITHUB_ACTIONS:-}" != true ]; then
    return 0
  fi
  local left
  for left in $(docker compose ls --all --quiet); do
    if is_project_of_an_earlier_attempt_of_this_run "$left"; then
      echo "Removing the compose project $left, left by an earlier attempt of this run."
      docker compose --project-name "$left" "${compose_files[@]}" down --volumes \
        || echo "::warning::Could not remove the compose project $left." >&2
    fi
  done
}

server_url() {
  local published
  published=$("${compose[@]}" port resolay 3000) || true
  if [[ ! $published =~ :[1-9][0-9]*$ ]]; then
    echo "Docker Compose reports no published port for port 3000 of the resolay service, so the test cannot reach the server." >&2
    return 1
  fi
  echo "http://127.0.0.1:${published##*:}"
}

run_script() {
  local url
  url=$(server_url)
  RESOLAY_URL=$url \
    UPGRADE_START_POINT=$1 \
    UPGRADE_RECEIVER_URL=http://host.docker.internal:$receiver_port/ \
    UPGRADE_MANIFEST=$work/manifest.json \
    node --conditions=@resolay/source "scripts/$2"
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
  if ! is_image_under_test "$running_image"; then
    echo "The server runs image $running_image, not the image under test: ${image_ids_under_test[*]}." >&2
    return 1
  fi
  echo "The server runs the image under test, $running_image."
}

require_only_the_later_identity_marked_as_predating_one_per_provider() {
  local marks expected
  marks=$(in_db psql --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align -U resolay -d resolay \
    --command "SELECT subject, predates_one_per_provider FROM user_identity WHERE subject LIKE 'upgrade-%' ORDER BY linked_at")
  expected=$'upgrade-earlier|f\nupgrade-later|t'
  if [ "$marks" != "$expected" ]; then
    echo "After the upgrade the seeded identities are marked $marks, not $expected." >&2
    return 1
  fi
  echo "After the upgrade only the later identity is marked as predating the limit of one identity per provider."
}

require_seeded_client_secret_to_open_with_the_same_key() {
  local sealed seeded
  sealed=$(in_db psql --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align -U resolay -d resolay \
    --command "SELECT config->>'clientSecret' FROM identity_provider WHERE slug = 'upgrade-idp'")
  seeded=$(node --print 'require(process.argv[1]).identityFixture.clientSecret' "$work/manifest.json")
  if ! printf '%s\n%s' "$sealed" "$seeded" | "${compose[@]}" exec -T resolay node --input-type=module --eval '
      import { text } from "node:stream/consumers";
      import { open, parseSecretKey } from "/app/dist/secret-box.js";
      const [sealed, seeded] = (await text(process.stdin)).split("\n");
      const key = parseSecretKey(process.env.RESOLAY_SECRET_KEY ?? "");
      let opened = null;
      try {
        opened = open(key, Buffer.from(sealed, "base64url"));
      } catch {}
      process.exit(sealed !== "" && opened === seeded ? 0 : 1);
    '; then
    echo "The identity provider's sealed client secret does not open to the seeded value with the server's own secret box and RESOLAY_SECRET_KEY." >&2
    return 1
  fi
  echo "The identity provider's sealed client secret opens to the seeded value with the same RESOLAY_SECRET_KEY."
}

wait_until_postgres_accepts_tcp() {
  local attempts
  for attempts in $(seq 1 60); do
    if in_db pg_isready --quiet --host 127.0.0.1 -U resolay -d resolay; then
      return 0
    fi
    sleep 1
  done
  echo "Postgres did not accept TCP connections within 60 seconds, so its first start never finished." >&2
  return 1
}

pull_release() {
  scripts/ci-download.sh docker pull --quiet "$release_repository:$1"
}

smoke() {
  echo "Run the smoke program's stage $2 in $1."
  "${compose[@]}" exec -T --env RESOLAY_REHEARSAL_RUN="$project" resolay node dist/rehearsal/smoke.js "$2"
}

require_newest_release_to_work_on_the_updated_database() {
  local drizzle=apps/server/drizzle image=$release_repository:$newest_release
  local released added tag oldest declared=
  released=$(git show "v$newest_release:$drizzle/meta/_journal.json")
  added=$(jq --raw-output --argjson released "$released" \
    '[.entries[].tag] - [$released.entries[].tag] | .[]' "$drizzle/meta/_journal.json")
  for tag in $added; do
    oldest=$(jq --null-input --raw-output --arg release "$newest_release" '
      def version: split(".") | map(tonumber);
      input.rollback.oldest | if version > ($release | version) then . else "" end
    ' "$drizzle/$tag.impact.json")
    if [ -n "$oldest" ]; then declared+=" $tag.impact.json declares rollback.oldest $oldest."; fi
  done
  added=${added//$'\n'/, }
  if [ -n "$declared" ]; then
    echo "::notice::Basic work with $newest_release on the updated database is not checked:$declared"
    return 0
  fi

  in_db psql --set ON_ERROR_STOP=1 --quiet -U resolay -d resolay \
    --command "CREATE SCHEMA rehearsal; CREATE TABLE rehearsal.marker (run_id text NOT NULL); INSERT INTO rehearsal.marker VALUES ('$project')"
  smoke "$UPGRADE_IMAGE_UNDER_TEST" write
  echo "Start $image again, on the database that $UPGRADE_IMAGE_UNDER_TEST updated."
  if ! {
    UPGRADE_IMAGE=$image "${compose[@]}" up --detach --no-build --pull never --wait --wait-timeout 120 \
      && require_server_version "$newest_release" \
      && { { "${compose[@]}" exec -T resolay test -e dist/rehearsal/smoke.js && echo "Use the smoke program of $image."; } || { echo "$image has no smoke program. Use a copy from $UPGRADE_IMAGE_UNDER_TEST." && docker run --rm --entrypoint cat "$UPGRADE_IMAGE_UNDER_TEST" dist/rehearsal/smoke.js | "${compose[@]}" exec -T --user root resolay sh -c 'mkdir dist/rehearsal && cat > dist/rehearsal/smoke.js'; }; } \
      && smoke "$image" carried \
      && smoke "$image" write
  }; then
    echo "::error::$newest_release does not do basic work on the updated database. Migrations it does not have: ${added:-none}. Change the migration that breaks it, or correct rollback.oldest in that migration's impact file." >&2
    return 1
  fi
  echo "$newest_release reads, edits and creates a project and a task on the updated database."
}

upgrade_from() {
  local start_point=$1 started=$SECONDS
  RESOLAY_SECRET_KEY=$(head -c 32 /dev/urandom | base64)
  RESOLAY_SETUP_TOKEN=upgrade-$(random_hex 16)

  echo "Upgrade from $start_point: start $release_repository:$start_point on an empty database and seed it."
  "${compose[@]}" down --volumes
  if [ -n "$pull_pid" ]; then
    wait "$pull_pid"
    pull_pid=
  else
    pull_release "$start_point"
  fi
  if [ -n "${2:-}" ]; then
    pull_release "$2" &
    pull_pid=$!
  fi
  UPGRADE_IMAGE=$release_repository:$start_point \
    "${compose[@]}" up --detach --no-build --pull never --wait --wait-timeout 120
  require_server_version "$start_point"
  run_script "$start_point" upgrade-seed.ts

  echo "Upgrade from $start_point: stop the server, add two identities of one person at one provider, and dump the database."
  "${compose[@]}" stop resolay
  UPGRADE_MANIFEST=$work/manifest.json node --conditions=@resolay/source scripts/upgrade-identity-fixture.ts \
    | in_db psql --set ON_ERROR_STOP=1 --quiet -U resolay -d resolay
  in_db pg_dump -U resolay -Fc resolay > "$work/resolay.dump.partial"
  mv "$work/resolay.dump.partial" "$work/resolay.dump"

  echo "Upgrade from $start_point: remove the stack, restore into a new database on a new Postgres volume, and switch to it."
  "${compose[@]}" down --volumes
  "${compose[@]}" up --detach --no-build --pull never --wait --wait-timeout 120 db
  wait_until_postgres_accepts_tcp
  in_db pg_restore --list < "$work/resolay.dump" > /dev/null
  local databases
  databases=$(in_db psql -U resolay -d postgres -At \
    -c "SELECT datname FROM pg_database WHERE datname LIKE 'resolay%' ORDER BY 1")
  if [ "$databases" != resolay ]; then
    echo "Before the restore the databases named resolay* are $databases, not resolay alone." >&2
    return 1
  fi
  in_db createdb -U resolay resolay_restore
  in_db pg_restore -U resolay --exit-on-error --single-transaction -d resolay_restore < "$work/resolay.dump"
  in_db psql -U resolay -d resolay_restore -c '\dt' > /dev/null
  in_db psql -U resolay -d postgres -v ON_ERROR_STOP=1 --single-transaction \
    -c 'ALTER DATABASE resolay RENAME TO resolay_before_restore' \
    -c 'ALTER DATABASE resolay_restore RENAME TO resolay'

  echo "Upgrade from $start_point: start $UPGRADE_IMAGE_UNDER_TEST on the restored database with the same secret key."
  "${compose[@]}" up --detach --no-build --pull never --wait --wait-timeout 180
  require_image_under_test
  require_server_version "$version_under_test"
  local url readiness
  url=$(server_url)
  readiness=$(curl --silent --show-error --fail "$url/readyz")
  echo "readyz: $readiness"
  test "$readiness" = '{"status":"ready"}'
  require_only_the_later_identity_marked_as_predating_one_per_provider
  require_seeded_client_secret_to_open_with_the_same_key
  local unlinked
  unlinked=$(in_db psql --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align -U resolay -d resolay \
    --command "SELECT count(*) > 0 AND bool_and(outcome_id IS NULL) FROM task")
  test "$unlinked" = t
  echo "All seeded tasks have no project after the upgrade."
  run_script "$start_point" upgrade-check.ts
  in_db dropdb -U resolay resolay_before_restore
  if [ "$start_point" = "$newest_release" ]; then
    require_newest_release_to_work_on_the_updated_database
  fi

  "${compose[@]}" down --volumes
  echo "Upgrade from $start_point: passed in $((SECONDS - started)) seconds."
}

newest_release=
if [ "$#" -gt 0 ]; then
  start_points=("$@")
  echo "Start points named as arguments: basic work with the newest release on the updated database is not checked. A run without arguments checks it."
else
  listed=$(node scripts/upgrade-start-points.ts)
  newest_release=${listed##*$'\n'}
  mapfile -t start_points < <(printf '%s' "$listed")
  if [ "${UPGRADE_NEWEST_ONLY:-}" = true ]; then start_points=("${start_points[@]: -1}"); fi
fi

if [ "${#start_points[@]}" -eq 0 ]; then
  echo "::notice::The upgrade test has no start point: this commit descends from no earlier published release."
  exit 0
fi

scripts/ci-download.sh docker compose "${compose_files[@]}" pull --policy missing db
remove_stacks_left_by_earlier_attempts_of_this_run
workers=1
if [ "${GITHUB_ACTIONS:-}" = true ]; then workers=4; fi
pids=()
for ((i = 0; i < workers && i < ${#start_points[@]}; i++)); do
  (
    receiver_port=$((4402 + i))
    project=$run-$attempt-$(random_hex 4)
    compose=(docker compose --project-name "$project" "${compose_files[@]}")
    work=$(mktemp -d)
    pull_pid=
    trap remove_stack EXIT
    for ((j = i; j < ${#start_points[@]}; j += workers)); do
      next=
      if [ "${GITHUB_ACTIONS:-}" = true ]; then next=${start_points[j + workers]:-}; fi
      upgrade_from "${start_points[j]}" "$next"
    done
  ) &
  pids+=("$!")
done
status=0
for pid in "${pids[@]}"; do
  wait "$pid" || status=1
done
[ "$status" -eq 0 ] || exit 1
echo "upgrade test: passed from ${start_points[*]}"
