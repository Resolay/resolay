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

mkdir -p "${RESOLAY_E2E_OUTPUT_DIR:=$repo/e2e-compose-output/$project}"
output=$(cd "$RESOLAY_E2E_OUTPUT_DIR" && pwd)
build_output=$output/build.pipe
echo "$project" > "$output/project"
echo "e2e compose: project $project, output in $output"

thrice() {
  local attempt
  for attempt in 1 2 3; do
    if ${@+"$@"}; then
      return 0
    fi
  done
  return 1
}

save_postgres_log() {
  "${compose[@]}" logs --no-color --timestamps postgres > "$output/postgres.log" 2>&1
}

save_runner_log() {
  docker logs --timestamps "$runner" > "$output/runner.log" 2>&1
}

save_runner_exit_code() {
  docker inspect --format '{{.State.ExitCode}}' "$runner" > "$output/runner-exit-code"
}

copy_from_runner() {
  rm -rf "${output:?}/$2"
  docker cp "$runner:/src/apps/web/$1" "$output/$2" >/dev/null 2>&1
}

left_of_this_run() {
  docker ps --all "${of_this_run[@]}" --format 'container {{.Names}}' &&
    docker volume ls "${of_this_run[@]}" --format 'volume {{.Name}}' &&
    docker network ls "${of_this_run[@]}" --format 'network {{.Name}}' &&
    docker image ls "$RESOLAY_E2E_RUNNER_IMAGE" --format 'image {{.Repository}}:{{.Tag}}'
}

nothing_is_left() {
  local left
  left=$(left_of_this_run) && [ -z "$left" ]
}

remove_this_run() {
  docker rm --force --volumes "$runner" >/dev/null 2>&1
  "${compose[@]}" down --volumes --remove-orphans --timeout 10
  docker image rm --force "$RESOLAY_E2E_RUNNER_IMAGE" >/dev/null 2>&1
  nothing_is_left && nothing_is_left
}

save_and_remove() {
  local status=$?
  trap '' INT TERM
  set +e
  local started
  started=$(jobs -p)
  [ -z "$started" ] || kill $started 2>/dev/null
  wait
  rm -f "$build_output"
  thrice save_postgres_log
  if thrice docker inspect "$runner" >/dev/null 2>&1; then
    thrice docker stop -t 10 "$runner" >/dev/null
    thrice save_runner_log
    thrice save_runner_exit_code
    thrice copy_from_runner test-results test-results
    thrice copy_from_runner dist web-dist
  fi
  if ! thrice remove_this_run; then
    echo "e2e compose: still present after the cleanup:" >&2
    left_of_this_run 2>&1 | tee "$output/leftovers" >&2
    [ "$status" -ne 0 ] || status=1
  fi
  echo "e2e compose: exit code $status, logs in $output"
  exit "$status"
}
trap save_and_remove EXIT
trap 'trap "" INT TERM; exit 130' INT
trap 'trap "" INT TERM; exit 143' TERM

rm -f "$build_output"
mkfifo "$build_output"
"${compose[@]}" --progress plain build runner > "$build_output" 2>&1 &
build=$!
tee "$output/build.log" < "$build_output" &
built=0
wait "$build" || built=$?
wait
rm -f "$build_output"
[ "$built" -eq 0 ] || exit "$built"

"${compose[@]}" run --no-TTY --name "$runner" runner ${@+"$@"} &
wait $!
