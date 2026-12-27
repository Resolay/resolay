#!/usr/bin/env bash
set -uo pipefail
export GIO_USE_NETWORK_MONITOR=base
export PATH="$HOME/.local/bin:$PATH"

kept=/home/pwuser/results
output=${CI:+test-results}
output=${output:-$kept}
shards=${E2E_SHARDS-1}
if ! [[ $shards =~ ^[1-9][0-9]?$ ]]; then
  echo "E2E_SHARDS must be a number from 1 to 99." >&2
  exit 2
fi
if ! [[ ${E2E_PART-1/1} =~ ^([1-9][0-9]?)/([1-9][0-9]?)$ ]] || ((BASH_REMATCH[1] > BASH_REMATCH[2])); then
  echo "E2E_PART must be a part and the number of parts, such as 2/4." >&2
  exit 2
fi
first=$(((BASH_REMATCH[1] - 1) * shards + 1))
last=$((BASH_REMATCH[1] * shards))
total=$((BASH_REMATCH[2] * shards))
mkdir -p "$output" || exit 1
[ -z "${E2E_REPORTS:-}" ] || mkdir -p /home/pwuser/reports || exit 1

if [[ ${E2E_PART:-} = */8 ]]; then
  cat > e2e/zz-ci-failure.spec.ts <<'TEST'
import { expect, test } from "@playwright/test";
test("the browser reports a deliberate failure", async ({ page }) => {
  await page.goto("/");
  expect(await page.title(), "Deliberate browser failure").toBe("Deliberately incorrect title");
});
TEST
fi

run_shard() {
  local shard=$1
  shift
  if [ -n "${E2E_REPORTS:-}" ]; then export PLAYWRIGHT_JSON_OUTPUT_FILE="/home/pwuser/reports/$shard.json"; fi
  RESOLAY_E2E_PORT=$((4318 + shard)) node ../../scripts/clean-run.ts pnpm exec playwright test --shard="$shard/$total" \
    --output="$output/shard-$shard" "$@" 2>&1 | sed -u "s|^|[shard $shard] |" | tee "$output/shard-$shard.log"
}

pids=()
for ((shard = first; shard <= last; shard++)); do
  run_shard "$shard" "$@" &
  pids+=("$!")
done
status=0
for pid in "${pids[@]}"; do
  wait "$pid" || { code=$?; [ "$status" -ne 0 ] || status=$code; }
done

if [ "$status" -eq 0 ]; then
  rm -rf "$output"/shard-*
elif [ -n "${CI:-}" ]; then
  find "$output" \( -name error-context.md -o -name 'shard-*.log' \) -delete \
    && node scripts/failure-artifacts.ts --public dist "$output" \
    && mv "$output"/* "$kept" \
    && [ -n "$(find "$kept" -type f -print -quit)" ] \
    && touch "$kept/.scanned"
fi
exit "$status"
