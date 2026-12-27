#!/usr/bin/env bash
set -euo pipefail
errors=$(mktemp)
trap 'rm -f "$errors"' EXIT
for attempt in 1 2 3 4; do
  if output=$("$@" 2>"$errors"); then printf '%s\n' "$output"; exit 0; fi
  cat "$errors" >&2
  if ((attempt == 4)) || ! grep -qiE '(HTTP[^0-9]{0,25}|status[^0-9]{0,25}|: )(429|5[0-9][0-9])\b|toomanyrequests:|connection (reset|refused|timed out|closed)|\bEOF\b|empty reply from server|i/o timeout|TLS handshake timeout|temporary failure in name resolution' "$errors"; then
    echo "Download failed: $*" >&2; exit 1
  fi
  echo "Download attempt $attempt failed. Trying again." >&2
  sleep "$attempt"
done
