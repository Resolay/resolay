#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <bash-3.2|build-failure|concurrent|interrupted|full|screened> <output directory>" >&2
  exit 2
fi

scripts=$(cd "$(dirname "$0")" && pwd)
stack=$scripts/../docker/compose.e2e.yaml
proof=$1
mkdir -p "$2"
output=$(cd "$2" && pwd)
mismatches=0

mismatch() {
  echo "MISMATCH: $*"
  mismatches=$((mismatches + 1))
}

same() {
  if [ "$2" = "$3" ]; then
    echo "ok: $1 is ${2:-(nothing)}"
  else
    mismatch "$1 is ${2:-(nothing)}, expected ${3:-(nothing)}"
  fi
}

other_than() {
  if [ -n "$2" ] && [ "$2" != "$3" ]; then
    echo "ok: $1 is $2, not $3"
  else
    mismatch "$1 is ${2:-(nothing)}, expected a value other than $3"
  fi
}

saved() {
  local directory=$1 kept
  shift
  for kept in "$@"; do
    if [ -s "$directory/$kept" ]; then
      echo "ok: $kept is saved in $directory"
    else
      mismatch "$kept is missing or empty in $directory"
    fi
  done
}

docker_objects() {
  docker ps --all --format 'container {{.Names}}' | sort
  docker volume ls --format 'volume {{.Name}}' | sort
  docker network ls --format 'network {{.Name}}' | sort
}

project_in() {
  cat "$1/project"
}

start_run() {
  local directory=$1
  shift
  RESOLAY_E2E_OUTPUT_DIR=$directory setsid env --default-signal=INT,TERM "$scripts/e2e-compose.sh" "$@" &
  run=$!
}

has_ended() {
  local state
  state=$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut --characters=1 || true)
  [ -z "$state" ] || [ "$state" = Z ]
}

run_ends() {
  ended_with=0
  wait "$1" || ended_with=$?
}

runner_is_running() {
  local directory=$1 pid=$2 waited=0
  until [ -f "$directory/project" ] &&
    [ "$(docker inspect --format '{{.State.Running}}' "$(project_in "$directory")-runner" 2>/dev/null)" = true ]; do
    if has_ended "$pid"; then
      mismatch "scripts/e2e-compose.sh ended before its runner started"
      return 1
    fi
    if [ "$waited" -ge 1800 ]; then
      mismatch "no running runner after $waited seconds"
      return 1
    fi
    sleep 2
    waited=$((waited + 2))
  done
  sleep 20
}

host_config() {
  docker inspect --format "{{$2}}" "$1"
}

inside() {
  docker exec "$1" sh -c "$2" 2>/dev/null
}

bytes() {
  numfmt --from=iec "${1^^}"
}

observe_container() {
  local container=$1 cpus=$2 memory=$3 pids=$4 mounts=$5
  local nano
  nano=$(awk -v cpus="$cpus" 'BEGIN { printf "%.0f", cpus * 1000000000 }')
  same "$container HostConfig.NanoCpus" "$(host_config "$container" .HostConfig.NanoCpus)" "$nano"
  same "$container HostConfig.Memory" "$(host_config "$container" .HostConfig.Memory)" "$(bytes "$memory")"
  same "$container HostConfig.PidsLimit" "$(host_config "$container" .HostConfig.PidsLimit)" "$pids"
  same "$container HostConfig.PidMode" "$(host_config "$container" .HostConfig.PidMode)" ""
  other_than "$container HostConfig.IpcMode" "$(host_config "$container" .HostConfig.IpcMode)" host
  other_than "$container HostConfig.NetworkMode" "$(host_config "$container" .HostConfig.NetworkMode)" host
  same "$container HostConfig.Privileged" "$(host_config "$container" .HostConfig.Privileged)" false
  same "$container number of added capabilities" "$(host_config "$container" 'len .HostConfig.CapAdd')" 0
  same "$container mounts, each as type and destination" \
    "$(host_config "$container" 'range .Mounts}}{{.Type}} {{.Destination}};{{end')" "$mounts"
  same "$container cgroup cpu.max" "$(inside "$container" 'cat /sys/fs/cgroup/cpu.max')" "$((nano / 10000)) 100000"
  same "$container cgroup memory.max" "$(inside "$container" 'cat /sys/fs/cgroup/memory.max')" "$(bytes "$memory")"
  same "$container cgroup pids.max" "$(inside "$container" 'cat /sys/fs/cgroup/pids.max')" "$pids"
}

observe_limits_and_namespaces() {
  local directory=$1 pid=$2
  runner_is_running "$directory" "$pid" || return 1
  local postgres runner seen
  postgres=$(project_in "$directory")-postgres-1
  runner=$(project_in "$directory")-runner
  observe_container "$postgres" "$RESOLAY_E2E_POSTGRES_CPUS" "$RESOLAY_E2E_POSTGRES_MEMORY" \
    "$RESOLAY_E2E_POSTGRES_PIDS" "volume /var/lib/postgresql;"
  observe_container "$runner" "$RESOLAY_E2E_RUNNER_CPUS" "$RESOLAY_E2E_RUNNER_MEMORY" \
    "$RESOLAY_E2E_RUNNER_PIDS" ""
  same "$runner HostConfig.ShmSize" "$(host_config "$runner" .HostConfig.ShmSize)" "$(bytes "$RESOLAY_E2E_RUNNER_SHM")"
  same "the user in $runner" "$(inside "$runner" 'id -un')" node
  same "PID 1 in $runner" "$(inside "$runner" 'cat /proc/1/comm')" docker-init
  other_than "the PID namespace of $runner" "$(inside "$runner" 'readlink /proc/self/ns/pid')" \
    "$(readlink /proc/self/ns/pid)"
  seen=$(inside "$runner" 'cat /proc/[0-9]*/comm' || true)
  echo "processes that $runner sees: $(sort <<<"$seen" | uniq --count | awk '{ printf "%s x%s, ", $2, $1 }')"
  echo "processes on the host: $(ps -e --no-headers | wc --lines)"
  other_than "the number of dockerd processes on the host" "$(pgrep --count --exact dockerd)" 0
  same "the number of docker-init processes in the list that $runner sees" \
    "$(grep --count --line-regexp docker-init <<<"$seen")" 1
  same "the number of dockerd, containerd, systemd and postgres processes in that list" \
    "$(grep --count --extended-regexp '^(dockerd|containerd|systemd|postgres)$' <<<"$seen")" 0
}

default_of() {
  jq --raw-output ".services.$1.$2" <<<"$defaults"
}

expect_the_defaults_of_the_stack() {
  local defaults
  defaults=$(docker compose --file "$stack" config --format json || true)
  RESOLAY_E2E_POSTGRES_CPUS=$(default_of postgres cpus)
  RESOLAY_E2E_POSTGRES_MEMORY=$(default_of postgres mem_limit)
  RESOLAY_E2E_POSTGRES_PIDS=$(default_of postgres pids_limit)
  RESOLAY_E2E_RUNNER_CPUS=$(default_of runner cpus)
  RESOLAY_E2E_RUNNER_MEMORY=$(default_of runner mem_limit)
  RESOLAY_E2E_RUNNER_PIDS=$(default_of runner pids_limit)
  RESOLAY_E2E_RUNNER_SHM=$(default_of runner shm_size)
  echo "defaults that docker compose config reads from docker/compose.e2e.yaml:" \
    "postgres cpus $RESOLAY_E2E_POSTGRES_CPUS, mem_limit $RESOLAY_E2E_POSTGRES_MEMORY, pids_limit $RESOLAY_E2E_POSTGRES_PIDS;" \
    "runner cpus $RESOLAY_E2E_RUNNER_CPUS, mem_limit $RESOLAY_E2E_RUNNER_MEMORY, pids_limit $RESOLAY_E2E_RUNNER_PIDS," \
    "shm_size $RESOLAY_E2E_RUNNER_SHM"
}

nothing_is_left_of() {
  local name filter
  name=$(project_in "$1")
  filter=(--filter "label=com.docker.compose.project=$name")
  same "docker ps --all for $name" "$(docker ps --all "${filter[@]}" --format '{{.Names}}')" ""
  same "docker volume ls for $name" "$(docker volume ls "${filter[@]}" --format '{{.Name}}')" ""
  same "docker network ls for $name" "$(docker network ls "${filter[@]}" --format '{{.Name}}')" ""
  same "docker image ls for resolay-e2e-runner:${name#resolay-e2e-}" \
    "$(docker image ls "resolay-e2e-runner:${name#resolay-e2e-}" --format '{{.Repository}}:{{.Tag}}')" ""
}

host_is_as_before() {
  same "the difference in the host's containers, volumes and networks from before the run" \
    "$(diff <(echo "$objects_before") <(docker_objects) || true)" ""
}

under_bash_3_2() {
  local repository stub=$output/docker interrupted=resolay-e2e-bash-3-2-$$ status=0 waited=0
  repository=$(cd "$scripts/.." && pwd)
  local in_bash_3_2=(--volume "$repository:/repo:ro" --volume "$stub:/usr/local/bin/docker:ro"
    --env RESOLAY_E2E_OUTPUT_DIR=/output/run)
  printf '%s\n' '#!/bin/sh' 'echo "stub docker $*" >&2' \
    'case "$*" in *"run --no-TTY"*) sleep "${STUB_RUN_SECONDS:-0}" ;; esac' > "$stub"
  chmod +x "$stub"
  mkdir -p "$output/plain" "$output/interrupted"
  same "the version of bash in the bash:3.2 image" \
    "$(docker run --rm bash:3.2 bash -c 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"')" 3.2
  docker run --rm "${in_bash_3_2[@]}" --volume "$output/plain:/output" \
    bash:3.2 bash /repo/scripts/e2e-compose.sh || status=$?
  same "the exit code of scripts/e2e-compose.sh under bash 3.2, without arguments and with a docker that does nothing" \
    "$status" 0
  saved "$output/plain/run" project build.log postgres.log runner.log
  docker run --detach --name "$interrupted" "${in_bash_3_2[@]}" --volume "$output/interrupted:/output" \
    --env STUB_RUN_SECONDS=600 bash:3.2 bash /repo/scripts/e2e-compose.sh inbox >/dev/null
  until [ "$(docker logs "$interrupted" 2>&1 | grep --count 'run --no-TTY')" != 0 ] || [ "$waited" -ge 60 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  echo "sending SIGINT to scripts/e2e-compose.sh under bash 3.2 while its docker compose run sleeps"
  docker kill --signal INT "$interrupted" >/dev/null
  same "the exit code of scripts/e2e-compose.sh under bash 3.2 after SIGINT" "$(docker wait "$interrupted")" 130
  docker logs "$interrupted" 2>&1 | sed 's/^/bash 3.2: /'
  same "the number of docker compose down calls of its cleanup" \
    "$(docker logs "$interrupted" 2>&1 | grep --count ' down --volumes ')" 1
  saved "$output/interrupted/run" project build.log postgres.log runner.log
  docker rm "$interrupted" >/dev/null
}

build_that_fails() {
  local directory=$output/run
  if [ -e "$directory" ] || [ -L "$directory" ]; then
    mismatch "$directory exists before the run, so its files would not come from this proof"
    return
  fi
  BUILDX_BUILDER=no-such-builder DOCKER_DEFAULT_PLATFORM=linux/no-such-architecture start_run "$directory"
  run_ends "$run"
  same "the exit code of scripts/e2e-compose.sh after a failed build" "$ended_with" 1
  saved "$directory" project build.log
  same "whether build.log names the missing builder" \
    "$(grep --quiet --fixed-strings no-such-builder "$directory/build.log" && echo yes || echo no)" yes
  same "what a run whose runner never started saved from the runner" \
    "$(cd "$directory" && ls -d runner.log runner-exit-code test-results web-dist 2>/dev/null || true)" ""
  nothing_is_left_of "$directory"
}

interrupted_twice_under_the_default_limits() {
  local directory=$output/run
  unset RESOLAY_E2E_POSTGRES_CPUS RESOLAY_E2E_POSTGRES_MEMORY RESOLAY_E2E_POSTGRES_PIDS
  unset RESOLAY_E2E_RUNNER_CPUS RESOLAY_E2E_RUNNER_MEMORY RESOLAY_E2E_RUNNER_PIDS RESOLAY_E2E_RUNNER_SHM
  start_run "$directory"
  expect_the_defaults_of_the_stack || true
  observe_limits_and_namespaces "$directory" "$run" || true
  echo "sending SIGINT to the process group of scripts/e2e-compose.sh, as Ctrl+C in a terminal does"
  kill -INT -- "-$run" || true
  until has_ended "$run" || ! docker inspect "$(project_in "$directory")-runner" >/dev/null 2>&1; do
    sleep 0.2
  done
  same "whether scripts/e2e-compose.sh is still cleaning up once it has removed its runner" \
    "$(has_ended "$run" && echo no || echo yes)" yes
  echo "sending SIGINT to the process group again"
  kill -INT -- "-$run" || true
  run_ends "$run"
  same "the exit code of scripts/e2e-compose.sh" "$ended_with" 130
  saved "$directory" build.log postgres.log runner.log runner-exit-code web-dist/index.html
  nothing_is_left_of "$directory"
}

both_have_containers() {
  local waited=0
  until [ -f "$1/project" ] && [ -f "$2/project" ] &&
    [ -n "$(docker ps --quiet --filter "label=com.docker.compose.project=$(project_in "$1")")" ] &&
    [ -n "$(docker ps --quiet --filter "label=com.docker.compose.project=$(project_in "$2")")" ]; do
    if has_ended "$3" || has_ended "$4" || [ "$waited" -ge 1800 ]; then
      mismatch "the two runs had no containers at the same time, after $waited seconds"
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  echo "ok: $(project_in "$1") and $(project_in "$2") have running containers at the same time"
}

two_runs_at_once() {
  local failing terminated
  start_run "$output/terminated"
  terminated=$run
  runner_is_running "$output/terminated" "$terminated" || true
  start_run "$output/failing" --project=exit-code-probe exit-code.probe
  failing=$run
  both_have_containers "$output/failing" "$output/terminated" "$failing" "$terminated" || true
  run_ends "$failing"
  same "the exit code of the scripts/e2e-compose.sh that runs the failing test" "$ended_with" 1
  same "whether the other scripts/e2e-compose.sh still runs the full suite" \
    "$(has_ended "$terminated" && echo no || echo yes)" yes
  echo "sending SIGTERM to the scripts/e2e-compose.sh that runs the full suite"
  kill -TERM "$terminated" || true
  run_ends "$terminated"
  same "the exit code of the scripts/e2e-compose.sh that received SIGTERM" "$ended_with" 143
  other_than "the project of the second run" "$(project_in "$output/terminated")" "$(project_in "$output/failing")"
  same "the runner's exit code of the failing test" "$(cat "$output/failing/runner-exit-code")" 1
  same "the number of log lines that count one failed test" \
    "$(grep --count ' 1 failed$' "$output/failing/runner.log" || true)" 1
  saved "$output/failing" build.log postgres.log runner.log test-results/.last-run.json web-dist/index.html
  saved "$output/terminated" build.log postgres.log runner.log runner-exit-code web-dist/index.html
  nothing_is_left_of "$output/failing"
  nothing_is_left_of "$output/terminated"
}

full_suite_under_limits() {
  local directory=$output/run
  : "${RESOLAY_E2E_POSTGRES_CPUS:?} ${RESOLAY_E2E_POSTGRES_MEMORY:?} ${RESOLAY_E2E_POSTGRES_PIDS:?}"
  : "${RESOLAY_E2E_RUNNER_CPUS:?} ${RESOLAY_E2E_RUNNER_MEMORY:?} ${RESOLAY_E2E_RUNNER_PIDS:?} ${RESOLAY_E2E_RUNNER_SHM:?}"
  start_run "$directory"
  observe_limits_and_namespaces "$directory" "$run" || true
  run_ends "$run"
  same "the exit code of scripts/e2e-compose.sh" "$ended_with" 0
  same "the runner's exit code" "$(cat "$directory/runner-exit-code")" 0
  saved "$directory" build.log postgres.log runner.log test-results/.last-run.json web-dist/index.html
  nothing_is_left_of "$directory"
}

screened_for_upload() {
  local key_material=(node "$scripts/../apps/web/scripts/failure-artifacts.ts")
  local built results
  while read -r built; do
    key_material+=(--public "$built")
  done < <(find "$output" -type d -name web-dist)
  find "$output" -name error-context.md -delete
  while read -r results; do
    if ! "${key_material[@]}" "$results"; then
      echo "leaving $results out of the upload"
      rm -rf "$results"
    fi
  done < <(find "$output" -type d -name test-results)
  "${key_material[@]}" "$output"
  find "$output" -depth -type d -name web-dist -exec rm -rf {} +
}

proven() {
  local objects_before
  objects_before=$(docker_objects)
  case $proof in
    bash-3.2) under_bash_3_2 ;;
    build-failure) build_that_fails ;;
    interrupted) interrupted_twice_under_the_default_limits ;;
    concurrent) two_runs_at_once ;;
    full) full_suite_under_limits ;;
    screened) screened_for_upload ;;
    *)
      echo "unknown proof $proof" >&2
      return 2
      ;;
  esac
  [ "$proof" = screened ] || host_is_as_before
  [ "$mismatches" -eq 0 ]
}

proven 2>&1 | tee "$output/proof-$proof.txt"
