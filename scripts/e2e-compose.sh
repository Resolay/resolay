#!/usr/bin/env bash
set -euo pipefail

if ! docker compose version >/dev/null 2>&1; then
  echo "e2e compose: docker compose is not available. Install Docker Engine with Compose v2." >&2
  exit 2
fi

repo=$(cd "$(dirname "$0")/.." && pwd)
run=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
project=resolay-e2e-$run
runner=$project-runner
export RESOLAY_E2E_RUNNER_IMAGE=resolay-e2e-runner:$run
compose=(docker compose --project-name "$project" --file "$repo/docker/compose.e2e.yaml")
of_this_run=(--filter "label=com.docker.compose.project=$project")
step=

mkdir -p "${RESOLAY_E2E_OUTPUT_DIR:=$repo/e2e-compose-output/$project}"
output=$(cd "$RESOLAY_E2E_OUTPUT_DIR" && pwd)
echo "$project" > "$output/project"
echo "e2e compose: project $project, output in $output"

until_it_ends() {
  step=$!
  local status=0
  wait "$step" || status=$?
  step=
  return "$status"
}

left_of_this_run() {
  docker ps --all "${of_this_run[@]}" --format 'container {{.Names}}'
  docker volume ls "${of_this_run[@]}" --format 'volume {{.Name}}'
  docker network ls "${of_this_run[@]}" --format 'network {{.Name}}'
  docker image ls "$RESOLAY_E2E_RUNNER_IMAGE" --format 'image {{.Repository}}:{{.Tag}}'
}

save_and_remove() {
  local status=$?
  trap '' INT TERM
  set +e
  if [ -n "$step" ]; then
    kill "$step" 2>/dev/null
    wait "$step" 2>/dev/null
  fi
  "${compose[@]}" logs --no-color --timestamps postgres > "$output/postgres.log" 2>&1
  if docker inspect "$runner" >/dev/null 2>&1; then
    docker stop -t 10 "$runner" >/dev/null
    docker logs --timestamps "$runner" > "$output/runner.log" 2>&1
    docker inspect --format '{{.State.ExitCode}}' "$runner" > "$output/runner-exit-code"
    rm -rf "$output/test-results"
    docker cp "$runner:/src/apps/web/test-results" "$output/test-results" >/dev/null 2>&1
    rm -rf "$output/web-dist"
    docker cp "$runner:/src/apps/web/dist" "$output/web-dist" >/dev/null 2>&1
    docker rm --force --volumes "$runner" >/dev/null
  fi
  "${compose[@]}" down --volumes --remove-orphans --timeout 10
  docker image rm --force "$RESOLAY_E2E_RUNNER_IMAGE" >/dev/null 2>&1
  local left
  left=$(left_of_this_run)
  if [ -n "$left" ]; then
    echo "e2e compose: still present after the cleanup:" >&2
    echo "$left" | tee "$output/leftovers" >&2
    [ "$status" -ne 0 ] || status=1
  fi
  echo "e2e compose: exit code $status, logs in $output"
  exit "$status"
}
trap save_and_remove EXIT
trap 'trap "" INT TERM; exit 130' INT
trap 'trap "" INT TERM; exit 143' TERM

"${compose[@]}" --progress plain build runner > >(tee "$output/build.log") 2>&1 &
until_it_ends
"${compose[@]}" run --no-TTY --name "$runner" runner "$@" &
until_it_ends
