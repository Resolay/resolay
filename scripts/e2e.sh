#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
[ -n "${CI:-}" ] || [ "${RESOLAY_RUN_PLACES:-}" = 0 ] ||
  exec node scripts/clean-run.ts --let-finish scripts/e2e.sh "$@"

if [[ ${E2E_DELAY_CHANGED:-} == true ]]; then
  E2E_DELAY_LINES=$(git diff --unified=0 "$(git describe --tags --abbrev=0 --match 'v*' HEAD^1)" HEAD -- 'apps/web/e2e/*.spec.ts' |
    awk '/^\+\+\+ b\// {file=substr($0,7)}
         /^@@ / && $3 !~ /,0$/ {n=split(substr($3,2),a,","); print file "\t" a[1] "\t" a[1]+(n==1?1:a[2])-1}' |
    jq -Rnc '[inputs | split("\t") | [.[0], (.[1,2] | tonumber)]] | select(length > 0)')
  export E2E_DELAY_LINES
  [[ -n $E2E_DELAY_LINES ]] || echo "No browser test lines were added or changed."
fi

if [[ ${E2E_ADD_CHANGED:-} == true ]]; then
  changed=$(git -c core.quotePath=true diff --name-only --diff-filter=d HEAD^1 HEAD -- apps/web/e2e apps/web/playwright.config.ts)
  added=() shared=() elsewhere=()
  while IFS= read -r file; do
    case "$file" in
      '' | apps/web/e2e/pull-request.txt) ;;
      apps/web/e2e/captures.spec.ts | apps/web/e2e/authentik-checklist.spec.ts) elsewhere+=("$file") ;;
      *.spec.ts | *.spec.ts\")
        if ! [[ $file =~ ^apps/web/e2e/[A-Za-z0-9._/-]+$ ]]; then
          echo "::error title=Browser test file name::Use only letters, digits, dots, dashes, underscores and slashes: $file"
          exit 1
        fi
        added+=("${file#apps/web/e2e/}") ;;
      *) shared+=("$file") ;;
    esac
  done <<< "$changed"
  E2E_ADDED_SPECS=$(IFS=$'\n'; echo "${added[*]}")
  export E2E_ADDED_SPECS
  [ ${#added[@]} -eq 0 ] || echo "::notice title=Changed browser test files::Every case of these ${#added[@]} files also runs: ${added[*]}"
  [ ${#elsewhere[@]} -eq 0 ] || echo "::warning title=Browser test files not run here::Run these on their own: ${elsewhere[*]}"
  [ ${#shared[@]} -eq 0 ] || echo "::warning title=Shared browser test files changed::Only the listed cases and the changed test files run here. To run every case, use gh workflow run full.yml --ref <branch>. Changed: ${shared[*]}"
fi

run=$(date +%Y%m%d-%H%M%S)-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')
image=resolay-e2e:$run
container=resolay-e2e-$run
network=resolay-e2e-$run
results=test-results/$run
builder='' base_layout=''
created_parent=0
active_pid= active_kind= timer= completed=0

problem() {
  echo "Could not $*." >&2
  [ "$status" -ne 0 ] || status=1
}

inspect() {
  local detail
  if detail=$(docker "$1" inspect --format "$3" "$2" 2>&1); then
    inspected=$detail
    return 0
  fi
  case "$detail" in
    *"No such $1:"*|*"network $2 not found"*) [ "$status" -ne 0 ] || problem "find $1 $2" ;;
    *) problem "inspect $1 $2: $detail" ;;
  esac
  return 1
}

owned_container() {
  local label
  inspect container "$container" '{{.Id}} {{index .Config.Labels "resolay.e2e.run"}} {{.State.Running}}' || return 1
  read -r id label running <<< "$inspected"
  if [ "$label" != "$run" ]; then
    problem "verify ownership of $container"
    return 1
  fi
}

stop_container() {
  if [ "$running" = true ] && ! docker kill "$id" >/dev/null 2>&1; then
    if inspect container "$id" '{{.State.Running}}' && [ "$inspected" = true ]; then
      problem "stop $container"
    fi
  fi
}

finish() {
  local status=$? inspected id running
  trap '' HUP INT TERM USR1
  set +e
  [ -z "$timer" ] || kill "$timer" 2>/dev/null
  if [ -n "$active_pid" ]; then
    kill -TERM "$active_pid" 2>/dev/null
    if [ "$active_kind" = run ] && owned_container; then stop_container; fi
    local deadline=$((SECONDS + 5))
    while (( SECONDS < deadline )) && kill -0 "$active_pid" 2>/dev/null; do
      sleep 0.1
    done
    kill -KILL "$active_pid" 2>/dev/null
    wait "$active_pid" 2>/dev/null
  fi
  [ -z "$timer" ] || wait "$timer" 2>/dev/null
  [ -z "$base_layout" ] || rm -rf -- "$base_layout"
  if [ "$active_kind" = run ] && owned_container; then
    stop_container
    if ! docker cp "$id:/home/pwuser/results/." "$results"; then
      problem "copy results from $container"
    elif [[ $completed = 1 && $status != 0 && -n ${CI:-} && -n ${GITHUB_OUTPUT:-} && -f $results/.scanned ]]; then
      rm "$results/.scanned" && [ -n "$(find "$results" -type f -print -quit)" ] &&
        echo "results=$results" >> "$GITHUB_OUTPUT"
    fi
    if [ -n "${E2E_REPORT_DIR:-}" ]; then
      docker cp "$id:/home/pwuser/reports/." "$E2E_REPORT_DIR" || problem "copy test reports from $container"
    fi
    docker rm --force --volumes "$id" >/dev/null || problem "remove container $container"
  fi
  if inspect network "$network" '{{.Id}}'; then
    docker network rm "$network" >/dev/null || problem "remove network $network"
  fi
  if [ -n "$builder" ]; then
    docker rm --force --volumes "$builder" >/dev/null || problem "remove build container $builder"
  elif inspect image "$image" '{{.Id}}'; then
    docker image rm --force "$image" >/dev/null || problem "remove image $image"
  fi
  rmdir "$results" 2>/dev/null
  [ "$created_parent" = 0 ] || rmdir test-results 2>/dev/null
  [ ! -d "$results" ] || echo "The run left its files in $results."
  exit "$status"
}

launch() {
  active_kind=$1
  docker "$@" <&0 &
  active_pid=$!
  local code=0
  wait "$active_pid" || code=$?
  active_pid=
  [ "$active_kind" != run ] || completed=1
  return "$code"
}

[ ! -L test-results ] || { echo "test-results must not be a symlink." >&2; exit 1; }
if mkdir test-results 2>/dev/null; then created_parent=1; fi
mkdir "$results"
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'echo "::error title=Browser tests timed out::The build and the tests did not finish within ${E2E_TIMEOUT:-30m}." >&2; exit 124' USR1
(
  trap 'kill "$!" 2>/dev/null; wait; exit' TERM
  sleep "${E2E_TIMEOUT:-30m}" &
  wait "$!" || true
  kill -USR1 "$$"
) >/dev/null 2>&1 &
timer=$!

limits=$(docker info --format '{{.MemoryLimit}} {{.CPUCfsQuota}} {{.CPUCfsPeriod}}')
if [ "$limits" != "true true true" ]; then
  echo "Docker must support memory and CPU quota limits." >&2
  exit 1
fi
cpus=${E2E_CPUS:-}
if [ -z "$cpus" ]; then
  cpus=$(docker info --format '{{.NCPU}}' || nproc)
  [ "$cpus" -le 4 ] || cpus=4
fi
runtime=() build_context=()
playwright_image=$(awk '/^FROM / {print $2; exit}' docker/e2e.Dockerfile)
if [ "${E2E_VOLUME:-}" = 1 ]; then
  image=$playwright_image
  docker image inspect "$image" >/dev/null 2>&1 || scripts/ci-download.sh docker pull --quiet "$image"
  builder=$container-build
  launch create --name "$builder" --interactive --user pwuser --volume /home/pwuser \
    --workdir /home/pwuser "$image" bash -ec '
      mkdir results resolay
      cd resolay
      tar -xf -
      export PATH="$HOME/.local/bin:$PATH"
      npm install --global --loglevel=http --fetch-retry-mintimeout=1000 --fetch-timeout=15000 --prefix "$HOME/.local" --no-audit --no-fund "$(node -p "require(\"./package.json\").packageManager")"
      pnpm install --frozen-lockfile
      pnpm build:e2e
    '
  launch start --attach --interactive "$builder" < <(git archive HEAD)
  runtime=(--env E2E_VOLUME --volumes-from "$builder" --user pwuser --workdir /home/pwuser/resolay/apps/web
    --env RESOLAY_CAPTURES_DIR=/home/pwuser/results/captures)
else
  if [ -n "${CI:-}" ]; then
    base_layout=$(mktemp -d)
    scripts/ci-image-base.sh "$playwright_image" "$base_layout" "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')"
    build_context=(--build-context "$playwright_image=oci-layout://$base_layout:local")
  fi
  launch build "${build_context[@]}" --output "type=image,name=$image,compression=uncompressed" --file docker/e2e.Dockerfile .
fi
launch network create --internal "$network" >/dev/null
launch run --name "$container" --label "resolay.e2e.run=$run" --network "$network" --init --shm-size 1g \
  --cpus "$cpus" --memory "${E2E_MEMORY:-4g}" --env CI --env RESOLAY_RUN_PLACES=0 --env E2E_SHARDS --env E2E_PART --env E2E_ADD_CHANGED --env E2E_ADDED_SPECS --env E2E_DELAY_SEED --env E2E_DELAY_LINES \
  --env "E2E_COMMIT=$(git rev-parse HEAD 2>/dev/null || echo unknown)" --env "E2E_REPORTS=${E2E_REPORT_DIR:+1}" \
  "${runtime[@]}" "$image" /home/pwuser/resolay/docker/e2e.sh "$@"
