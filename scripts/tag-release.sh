#!/usr/bin/env bash
set -euo pipefail

commit=$(git rev-parse HEAD)
version=$(git show HEAD:package.json | jq --raw-output .version)
previous=$(git show HEAD^1:package.json | jq --raw-output .version)
if [ "$version" = "$previous" ]; then
  echo "$commit does not change the version $version, so it gets no release tag"
  exit 0
fi
if [[ ! $version =~ ^0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "::error::$commit sets the version to $version, which is not a 0.Y.Z version." >&2
  exit 1
fi

GITHUB_SHA=$commit scripts/verify-release-ci.sh

tag=v$version
tagged=$(
  git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" \
    | awk -F '\t' -v ref="refs/tags/$tag" '
      $2 == ref && !sha { sha = $1 }
      $2 == ref "^{}" { sha = $1 }
      END { if (sha) print sha }
    '
)
if [ -z "$tagged" ]; then
  if ! git push origin "$commit:refs/tags/$tag"; then
    echo "::error::$tag was not created. If main changed a workflow file after $commit, push the tag as RELEASING.md describes, then re-run this job." >&2
    exit 1
  fi
elif [ "$tagged" != "$commit" ]; then
  echo "::error::$tag already points at $tagged, not at $commit. A release tag is never moved." >&2
  exit 1
fi

runs=$(gh run list --workflow release.yml --branch "$tag" --commit "$commit" --json databaseId --jq length)
if [ "$runs" -eq 0 ]; then
  gh workflow run release.yml --ref "refs/tags/$tag"
fi
