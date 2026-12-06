#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
receiver_port=4401
export POSTGRES_PASSWORD="agent-e2e-$RANDOM-$RANDOM"
RESOLAY_SECRET_KEY=$(openssl rand -base64 32)
export RESOLAY_SECRET_KEY
RESOLAY_SETUP_TOKEN="agent-e2e-$(openssl rand -hex 16)"
export RESOLAY_SETUP_TOKEN
export RESOLAY_EGRESS_ALLOW=host.docker.internal
compose=(docker compose --project-name resolay-agent-e2e
  --file "$root/docker/compose.yaml" --file "$root/docker/compose.agent-e2e.yaml")

cleanup() {
  "${compose[@]}" logs resolay || true
  "${compose[@]}" down --volumes || true
}
trap cleanup EXIT

"${compose[@]}" up --detach --no-build --wait --wait-timeout 120

cd "$root"
RESOLAY_URL=http://localhost:3000 \
  AGENT_E2E_RECEIVER_URL="http://host.docker.internal:$receiver_port/" \
  node --conditions=@resolay/source scripts/agent-e2e.ts
