#!/usr/bin/env bash
set -euo pipefail

git fetch --no-tags origin main
if [ "$(git rev-parse FETCH_HEAD)" != "$GITHUB_SHA" ]; then
  echo "::notice::Commit is not the tip of main; skipping documentation deployment."
  exit 0
fi

if [ -n "${DOCS_DEPLOY_COMMAND:-}" ]; then
  bash -c "$DOCS_DEPLOY_COMMAND"
else
  pnpm exec wrangler deploy --config docs/wrangler.jsonc
fi
