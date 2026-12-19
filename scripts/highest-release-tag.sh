#!/usr/bin/env bash
set -euo pipefail

tag=${GITHUB_REF_NAME:?}
highest=$(git ls-remote --tags --refs origin 'v0.*.*' | cut --fields=2 | sed 's|^refs/tags/||' | sort --version-sort | tail -n 1)
if [ "$tag" != "$highest" ]; then
  echo "::error::$tag is not the highest release tag, $highest. Publishing it would move latest back." >&2
  exit 1
fi
echo "$tag is the highest release tag"
