#!/usr/bin/env bash
set -uo pipefail

kept=/home/pwuser/results
output=${CI:+test-results}
output=${output:-$kept}
shards=${E2E_SHARDS:-1}
mkdir -p "$output"

run_shard() {
  local shard=$1
  shift
  RESOLAY_E2E_PORT=$((4318 + shard)) pnpm exec playwright test --shard="$shard/$shards" \
    --output="$output/shard-$shard" "$@" 2>&1 | sed -u "s|^|[shard $shard] |" | tee "$output/shard-$shard.log"
}

for ((shard = 1; shard <= shards; shard++)); do
  run_shard "$shard" "$@" &
done
status=0
for job in $(jobs -p); do wait "$job" || status=$?; done

if [ "$status" -eq 0 ]; then
  rm -rf "$output"/shard-*
elif [ -n "${CI:-}" ]; then
  find "$output" \( -name error-context.md -o -name 'shard-*.log' \) -delete \
    && node scripts/failure-artifacts.ts --public dist "$output" \
    && mv "$output"/* "$kept"
fi
exit "$status"
