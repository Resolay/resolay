#!/usr/bin/env bash
set -euo pipefail

env -u GITHUB_TOKEN AGENT_E2E_PORT=3001 AGENT_E2E_RECEIVER_PORT=4410 \
  bash scripts/agent-outage.sh > "$RUNNER_TEMP/outage.log" 2>&1 &
outage=$!
status=0
echo "::group::Upgrade test"
bash scripts/upgrade-test.sh || { echo "::error::Upgrade test failed"; status=1; }
echo "::endgroup::"
wait "$outage" || { echo "::error::Outage smoke test failed"; status=1; }
echo "::group::Outage smoke test"
cat "$RUNNER_TEMP/outage.log"
echo "::endgroup::"
exit "$status"
