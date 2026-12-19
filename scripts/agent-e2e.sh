#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
stack=$root/scripts/agent-e2e-stack.sh
export RESOLAY_PUBLIC_URL=http://localhost:3000
export RESOLAY_EGRESS_ALLOW=host.docker.internal
RESOLAY_SETUP_TOKEN="agent-e2e-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export RESOLAY_SETUP_TOKEN

trap 'status=$?; bash "$stack" down || true; exit "$status"' EXIT
bash "$stack" up

cd "$root"
RESOLAY_URL=$RESOLAY_PUBLIC_URL \
  AGENT_E2E_RECEIVER_URL=http://host.docker.internal:4401/ \
  node --conditions=@resolay/source scripts/agent-e2e.ts
