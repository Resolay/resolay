#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

run=$(date +%Y%m%d-%H%M%S)-$$
image=resolay-e2e:$run
container=resolay-e2e-$run
results=test-results/$run

remove_what_the_run_made() {
  local failed=0
  if docker container inspect "$container" >/dev/null 2>&1; then
    docker cp "$container:/home/pwuser/results/." "$results" || failed=1
  fi
  docker rm --force --volumes "$container" || failed=1
  docker image rm --force "$image" || failed=1
  return "$failed"
}

finish() {
  local status=$?
  trap '' HUP INT TERM
  set +e
  kill %?build 2>/dev/null
  while [ -n "$(jobs -r)" ]; do
    docker kill "$container" >/dev/null 2>&1
    sleep 0.2
  done
  remove_what_the_run_made >/dev/null &
  if ! wait $!; then
    echo "The run could not remove its container $container or its image $image." >&2
    [ "$status" -ne 0 ] || status=1
  fi
  rmdir "$results" test-results 2>/dev/null
  [ ! -d "$results" ] || echo "The run left its files in $results."
  exit "$status"
}

{
  set -m
  trap finish EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir -p "$results"

  docker build --output "type=image,name=$image,compression=uncompressed" --file docker/e2e.Dockerfile . &
  wait $!
  docker run --name "$container" --init --shm-size 1g \
    --cpus "${E2E_CPUS:-4}" --memory "${E2E_MEMORY:-4g}" --env CI --env E2E_SHARDS \
    --env "E2E_COMMIT=$(git rev-parse HEAD 2>/dev/null || echo unknown)" \
    "$image" timeout --kill-after=10 "${E2E_TIMEOUT:-30m}" /home/pwuser/resolay/docker/e2e.sh "$@" &
  wait $!
  exit
}
