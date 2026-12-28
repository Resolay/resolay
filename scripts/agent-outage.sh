#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
stack=$root/scripts/agent-e2e-stack.sh
record=${AGENT_OUTAGE_RECORD:-$PWD/agent-outage-record.json}
server_log=${AGENT_OUTAGE_SERVER_LOG:-$PWD/agent-outage-server.log}
export RESOLAY_PUBLIC_URL=http://localhost:${AGENT_E2E_PORT:-3000}
export AGENT_E2E_RECEIVER_URL=http://host.docker.internal:${AGENT_E2E_RECEIVER_PORT:-4401}/
export RESOLAY_EGRESS_ALLOW=host.docker.internal
RESOLAY_SETUP_TOKEN="agent-outage-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export RESOLAY_SETUP_TOKEN

trap 'status=$?; bash "$stack" down | tee "$server_log" || true; exit "$status"' EXIT
bash "$stack" up

RESOLAY_URL=$RESOLAY_PUBLIC_URL \
  AGENT_OUTAGE_RECEIVER_URL=$AGENT_E2E_RECEIVER_URL \
  AGENT_OUTAGE_RECORD=$record \
  AGENT_OUTAGE_SERVER_VERSION=$(bash "$stack" version) \
  node --conditions=@resolay/source "$root/scripts/agent-outage.ts"
