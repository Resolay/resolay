#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
compose=(docker compose --project-name "resolay-agent-e2e${AGENT_E2E_PORT:+-$AGENT_E2E_PORT}"
  --file "$root/docker/compose.yaml" --file "$root/docker/compose.agent-e2e.yaml")

random_hex() {
  head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
}

up() {
  : "${RESOLAY_PUBLIC_URL:?Set RESOLAY_PUBLIC_URL to the URL that the agent host uses to reach this host, such as http://resolay.example.test:3000.}"
  : "${RESOLAY_EGRESS_ALLOW:?Set RESOLAY_EGRESS_ALLOW to the host name or address of the agent host, which runs the webhook receiver.}"
  export RESOLAY_PUBLIC_URL RESOLAY_EGRESS_ALLOW
  POSTGRES_PASSWORD=$(random_hex 16)
  RESOLAY_SECRET_KEY=$(head -c 32 /dev/urandom | base64)
  RESOLAY_SETUP_TOKEN=${RESOLAY_SETUP_TOKEN:-agent-e2e-$(random_hex 16)}
  export POSTGRES_PASSWORD RESOLAY_SECRET_KEY RESOLAY_SETUP_TOKEN
  "${compose[@]}" down --volumes
  local image=${AGENT_E2E_IMAGE:-ghcr.io/resolay/resolay:latest}
  docker image inspect "$image" >/dev/null 2>&1 || "$root/scripts/ci-download.sh" docker pull --quiet "$image"
  "$root/scripts/ci-download.sh" "${compose[@]}" pull --policy missing db
  "${compose[@]}" up --detach --no-build --pull never --wait --wait-timeout 120
  local receiver_url=${AGENT_E2E_RECEIVER_URL:-http://$RESOLAY_EGRESS_ALLOW:4401/}
  echo "Resolay $("${compose[@]}" exec -T resolay resolay-server version) is up at $RESOLAY_PUBLIC_URL."
  echo "Setup token: $RESOLAY_SETUP_TOKEN"
  echo "On the agent host, in a checkout of this repository, run pnpm install, then:"
  printf 'RESOLAY_URL=%q RESOLAY_SETUP_TOKEN=%q AGENT_E2E_RECEIVER_URL=%q node --conditions=@resolay/source scripts/agent-e2e.ts\n' \
    "$RESOLAY_PUBLIC_URL" "$RESOLAY_SETUP_TOKEN" "$receiver_url"
}

with_placeholder_secrets() {
  POSTGRES_PASSWORD=${POSTGRES_PASSWORD:-unused} \
    RESOLAY_SECRET_KEY=${RESOLAY_SECRET_KEY:-unused} \
    "${compose[@]}" "$@"
}

case ${1:-} in
  up) up ;;
  version) with_placeholder_secrets exec -T resolay resolay-server version ;;
  down)
    with_placeholder_secrets logs --no-color resolay || true
    with_placeholder_secrets down --volumes
    ;;
  *)
    echo "Usage: $0 up | version | down" >&2
    exit 2
    ;;
esac
