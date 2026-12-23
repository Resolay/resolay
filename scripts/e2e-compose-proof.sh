#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <full|failing|interrupted|screened> <output directory>" >&2
  exit 2
fi

scripts=$(cd "$(dirname "$0")" && pwd)
proof=$1
mkdir -p "$2"
output=$(cd "$2" && pwd)
export RESOLAY_E2E_OUTPUT_DIR=$output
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
  local kept
  for kept in "$@"; do
    if [ -s "$output/$kept" ]; then
      echo "ok: $kept is saved in $output"
    else
      mismatch "$kept is missing or empty in $output"
    fi
  done
}

docker_objects() {
  docker ps --all --format 'container {{.Names}}' | sort
  docker volume ls --format 'volume {{.Name}}' | sort
  docker network ls --format 'network {{.Name}}' | sort
}

project() {
  cat "$output/project"
}

start_run() {
  rm -f "$output/project"
  objects_before=$(docker_objects)
  env --default-signal=INT,TERM "$scripts/e2e-compose.sh" "$@" &
  run=$!
}

run_exits_with() {
  local status=0
  wait "$run" || status=$?
  same "the exit code of scripts/e2e-compose.sh" "$status" "$1"
}

runner_is_running() {
  local waited=0
  until [ -f "$output/project" ] &&
    [ "$(docker inspect --format '{{.State.Running}}' "$(project)-runner" 2>/dev/null)" = true ]; do
    if ! kill -0 "$run" 2>/dev/null; then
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
  runner_is_running || return 1
  local postgres runner seen
  postgres=$(project)-postgres-1
  runner=$(project)-runner
  observe_container "$postgres" "$RESOLAY_E2E_POSTGRES_CPUS" "$RESOLAY_E2E_POSTGRES_MEMORY" \
    "$RESOLAY_E2E_POSTGRES_PIDS" "volume /var/lib/postgresql;"
  observe_container "$runner" "$RESOLAY_E2E_RUNNER_CPUS" "$RESOLAY_E2E_RUNNER_MEMORY" \
    "$RESOLAY_E2E_RUNNER_PIDS" ""
  same "$runner HostConfig.ShmSize" "$(host_config "$runner" .HostConfig.ShmSize)" "$(bytes "$RESOLAY_E2E_RUNNER_SHM")"
  same "the user in $runner" "$(inside "$runner" 'id -un')" node
  same "PID 1 in $runner" "$(inside "$runner" 'cat /proc/1/comm')" docker-init
  other_than "the PID namespace of $runner" "$(inside "$runner" 'readlink /proc/self/ns/pid')" \
    "$(readlink /proc/self/ns/pid)"
  seen=$(inside "$runner" 'cat /proc/[0-9]*/comm' | sort | uniq --count | awk '{ printf "%s x%s, ", $2, $1 }')
  echo "processes that $runner sees: $seen"
  echo "processes on the host: $(ps -e --no-headers | wc --lines)"
  other_than "the number of dockerd processes on the host" "$(pgrep --count --exact dockerd)" 0
  same "the number of dockerd, containerd, systemd and postgres processes that $runner sees" \
    "$(inside "$runner" 'cat /proc/[0-9]*/comm' | grep --count --extended-regexp '^(dockerd|containerd|systemd|postgres)$')" 0
}

nothing_is_left() {
  local name filter
  name=$(project)
  filter=(--filter "label=com.docker.compose.project=$name")
  same "docker ps --all for $name" "$(docker ps --all "${filter[@]}" --format '{{.Names}}')" ""
  same "docker volume ls for $name" "$(docker volume ls "${filter[@]}" --format '{{.Name}}')" ""
  same "docker network ls for $name" "$(docker network ls "${filter[@]}" --format '{{.Name}}')" ""
  same "docker image ls for resolay-e2e-runner:${name#resolay-e2e-}" \
    "$(docker image ls "resolay-e2e-runner:${name#resolay-e2e-}" --format '{{.Repository}}:{{.Tag}}')" ""
  same "the difference in the host's containers, volumes and networks from before the run" \
    "$(diff <(echo "$objects_before") <(docker_objects) || true)" ""
}

full_suite_under_limits() {
  : "${RESOLAY_E2E_POSTGRES_CPUS:?} ${RESOLAY_E2E_POSTGRES_MEMORY:?} ${RESOLAY_E2E_POSTGRES_PIDS:?}"
  : "${RESOLAY_E2E_RUNNER_CPUS:?} ${RESOLAY_E2E_RUNNER_MEMORY:?} ${RESOLAY_E2E_RUNNER_PIDS:?} ${RESOLAY_E2E_RUNNER_SHM:?}"
  start_run
  observe_limits_and_namespaces || true
  run_exits_with 0
  same "the runner's exit code" "$(cat "$output/runner-exit-code")" 0
  saved build.log postgres.log runner.log
  nothing_is_left
}

failing_test() {
  start_run --project=exit-code-probe exit-code.probe
  run_exits_with 1
  same "the runner's exit code" "$(cat "$output/runner-exit-code")" 1
  same "the number of log lines that count one failed test" \
    "$(grep --count ' 1 failed$' "$output/runner.log" || true)" 1
  saved build.log postgres.log runner.log test-results/.last-run.json
  nothing_is_left
}

interrupted_run() {
  start_run
  runner_is_running || true
  echo "sending SIGINT to scripts/e2e-compose.sh"
  kill -INT "$run" || true
  run_exits_with 130
  saved build.log postgres.log runner.log runner-exit-code
  nothing_is_left
}

screened_for_upload() {
  local key_material=(node "$scripts/../apps/web/scripts/failure-artifacts.ts")
  local built results
  for built in "$output"/*/web-dist; do
    key_material+=(--public "$built")
  done
  find "$output" -name error-context.md -delete
  for results in "$output"/*/test-results; do
    if ! "${key_material[@]}" "$results"; then
      echo "leaving $results out of the upload"
      rm -rf "$results"
    fi
  done
  "${key_material[@]}" "$output"
  rm -rf "$output"/*/web-dist
}

proven() {
  case $proof in
    full) full_suite_under_limits ;;
    failing) failing_test ;;
    interrupted) interrupted_run ;;
    screened) screened_for_upload ;;
    *)
      echo "unknown proof $proof" >&2
      return 2
      ;;
  esac
  [ "$mismatches" -eq 0 ]
}

proven 2>&1 | tee "$output/proof-$proof.txt"
