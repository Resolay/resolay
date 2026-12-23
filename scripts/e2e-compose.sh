#!/usr/bin/env bash
set -euo pipefail
unset CDPATH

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

: "${RESOLAY_E2E_OUTPUT_DIR:=$repo/e2e-compose-output/$project}"
requested=$RESOLAY_E2E_OUTPUT_DIR
while [ "${requested%/}" != "$requested" ]; do
  requested=${requested%/}
done
case $requested in
  /*) ;;
  *) requested=./$requested ;;
esac
leaf=${requested##*/}
case $leaf in
  "" | . | ..)
    echo "e2e compose: RESOLAY_E2E_OUTPUT_DIR must end in the name of a new directory, which $RESOLAY_E2E_OUTPUT_DIR does not" >&2
    exit 2
    ;;
esac
parent=${requested%/*}/
if ! mkdir -p "$parent" || ! parent=$(cd -P "$parent" && pwd -P) || ! mkdir "${parent%/}/$leaf"; then
  echo "e2e compose: each run creates its own output directory, so $RESOLAY_E2E_OUTPUT_DIR must be a new path in a writable directory" >&2
  exit 2
fi
output=${parent%/}/$leaf
build_output=$output/build.pipe
build_log_writer=
build_log_status=0
runner_requested=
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
  rm -rf "${output:?}/$2" &&
    copy_error=$(docker cp "$runner:/src/apps/web/$1" "$output/$2" 2>&1 >/dev/null)
}

runner_has_no() {
  case $copy_error in
    *"Could not find the file /src/apps/web/$1 in container"*) return 0 ;;
  esac
  return 1
}

not_saved() {
  echo "e2e compose: $1 is missing or incomplete${2:+: $2}" >&2
  [ "$status" -ne 0 ] || status=1
}

save_from_runner() {
  local artifact copy_error=
  if ! thrice docker inspect "$runner" >/dev/null 2>&1; then
    for artifact in runner.log runner-exit-code test-results web-dist; do
      not_saved "$artifact" "no container $runner"
    done
    return
  fi
  thrice docker stop -t 10 "$runner" >/dev/null
  thrice save_runner_log || not_saved runner.log
  thrice save_runner_exit_code || not_saved runner-exit-code
  if ! thrice copy_from_runner test-results test-results; then
    if runner_has_no test-results; then
      echo "e2e compose: Playwright wrote no test-results"
    else
      not_saved test-results "$copy_error"
    fi
  fi
  thrice copy_from_runner dist web-dist || not_saved web-dist "$copy_error"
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
  [ -z "$build_log_writer" ] || wait "$build_log_writer" || build_log_status=$?
  wait
  rm -f "$build_output"
  [ "$build_log_status" -eq 0 ] || not_saved build.log
  thrice save_postgres_log || not_saved postgres.log
  [ -z "$runner_requested" ] || save_from_runner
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

mkfifo "$build_output"
"${compose[@]}" --progress plain build runner > "$build_output" 2>&1 &
build=$!
tee "$output/build.log" < "$build_output" &
build_log_writer=$!
built=0
wait "$build" || built=$?
wait "$build_log_writer" || build_log_status=$?
build_log_writer=
rm -f "$build_output"
[ "$built" -eq 0 ] || exit "$built"

runner_requested=yes
"${compose[@]}" run --no-TTY --name "$runner" runner ${@+"$@"} &
wait $!
