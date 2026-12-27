#!/usr/bin/env bash
set -euo pipefail

commit=${GITHUB_SHA:?}
repository=${GITHUB_REPOSITORY:?}
if ! result=$(
  gh api --method GET --paginate "repos/$repository/actions/workflows/ci.yml/runs" \
    -f "head_sha=$commit" -f event=push -f branch=main |
    jq -ers --arg commit "$commit" '
      [.[].workflow_runs[] | select(.head_sha == $commit and .event == "push" and .head_branch == "main")]
      | max_by([.run_number, .run_attempt])
      | if . == null then "missing"
        elif .status != "completed" then "pending"
        else .conclusion end'
); then
  echo "::error::Could not check CI for $commit on main. Re-run the failed Release jobs after the Actions API is available." >&2
  exit 1
fi

case "$result" in
  success) echo "CI passed for $commit on main."; exit 0 ;;
  missing) message="No CI push run was found for $commit on main. Check the Actions tab. If there is no run to re-run, release the next patch version." ;;
  pending) message="CI for $commit on main is unfinished. Wait for it to succeed, then re-run the failed Release jobs." ;;
  *) message="CI for $commit on main concluded with $result. Re-run that CI, then re-run the failed Release jobs after it succeeds." ;;
esac
echo "::error::$message" >&2
exit 1
