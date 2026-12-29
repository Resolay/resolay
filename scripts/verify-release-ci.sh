#!/usr/bin/env bash
set -euo pipefail

commit=${GITHUB_SHA:?}
repository=${GITHUB_REPOSITORY:?}
if ! result=$(
  gh api --method GET --paginate "repos/$repository/actions/workflows/ci.yml/runs" \
    -f "head_sha=$commit" -f event=push -f branch=main |
    jq -ers --arg commit "$commit" --arg repo "$repository" '
      [.[].workflow_runs[] | select(
        .head_sha == $commit and .event == "push" and .head_branch == "main"
        and .repository.full_name == $repo and .head_repository.full_name == $repo
        and .path == ".github/workflows/ci.yml"
      )]
      | max_by([.run_number, .run_attempt])
      | if . == null then "missing"
        elif .status != "completed" then "pending"
        elif .conclusion != "success" then .conclusion
        elif any(.referenced_workflows[]?;
          .path == ($repo + "/.github/workflows/authentik-checklist.yml@" + $commit) and .sha == $commit
        ) then ["success", .id, .run_attempt] | @tsv
        else "checklist-missing" end'
); then
  echo "::error::Could not check CI for $commit on main. Re-run the failed Release jobs after the Actions API is available." >&2
  exit 1
fi

read -r result run attempt <<< "$result"
case "$result" in
  success)
    if gh api --paginate "repos/$repository/actions/runs/$run/jobs?filter=all" |
      jq -es --arg commit "$commit" --argjson run "$run" --argjson attempt "$attempt" '
        [.[].jobs[] | select(.name == "authentik-checklist / authentik-checklist")]
        | max_by(.run_attempt)
        | .head_sha == $commit and .run_id == $run and (0 < .run_attempt and .run_attempt <= $attempt)
          and .status == "completed" and .conclusion == "success"
      ' > /dev/null; then
      echo "CI and the Authentik checklist passed for $commit on main in run $run."
      exit 0
    fi
    ;&
  checklist-missing) message="CI has no successful Authentik checklist for $commit. Re-run failed CI jobs. If the checklist was skipped, release the next patch with a Release X.Y.Z title." ;;
  missing) message="No CI push run was found for $commit on main. Check the Actions tab. If there is no run to re-run, release the next patch version." ;;
  pending) message="CI for $commit on main is unfinished. Wait for it to succeed, then re-run the failed Release jobs." ;;
  *) message="CI for $commit on main concluded with $result. Re-run that CI, then re-run the failed Release jobs after it succeeds." ;;
esac
echo "::error::$message" >&2
exit 1
