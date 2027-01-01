#!/usr/bin/env bash
set -euo pipefail

commit=${GITHUB_SHA:?}
repository=${GITHUB_REPOSITORY:?}
if ! result=$(
  gh api --method GET --paginate "repos/$repository/actions/workflows/main.yml/runs" \
    -f "head_sha=$commit" -f event=push -f branch=main |
    jq -ers --arg commit "$commit" --arg repo "$repository" '
      [.[].workflow_runs[] | select(
        .head_sha == $commit and .event == "push" and .head_branch == "main"
        and .repository.full_name == $repo and .head_repository.full_name == $repo
        and .path == ".github/workflows/main.yml"
      )]
      | max_by([.run_number, .run_attempt])
      | if . == null then "missing"
        elif .status != "completed" then "pending"
        elif .conclusion != "success" then .conclusion
        elif any(.referenced_workflows[]?;
          .path == ($repo + "/.github/workflows/full.yml@" + $commit) and .sha == $commit
        ) then ["success", .id, .run_attempt] | @tsv
        else "incomplete" end'
); then
  echo "::error::Could not read the Main run for $commit. Re-run the failed Release jobs after the Actions API is available." >&2
  exit 1
fi

read -r result run attempt <<< "$result"
case "$result" in
  success)
    if gh api --paginate "repos/$repository/actions/runs/$run/jobs?filter=all" |
      jq -es --arg commit "$commit" --argjson run "$run" --argjson attempt "$attempt" '
        [.[].jobs[] | select(.name | startswith("full / "))]
        | group_by(.name) | map(max_by(.run_attempt))
        | all(.[]; .head_sha == $commit and .run_id == $run
            and (0 < .run_attempt and .run_attempt <= $attempt)
            and .status == "completed" and .conclusion == "success")
          and ([
            "full / ci / check",
            "full / ci / e2e",
            "full / ci / image",
            "full / formal / formal",
            "full / authentik-checklist / authentik-checklist"
          ] - map(.name) == [])
      ' > /dev/null; then
      echo "Every full check passed for $commit on main in run $run."
      exit 0
    fi
    ;&
  incomplete) message="A full check did not pass or did not run for $commit. Re-run the failed jobs of its Main run. If the full checks were skipped, release the next patch with a Release X.Y.Z title." ;;
  missing) message="No Main push run was found for $commit. Check the Actions tab. If there is no run to re-run, release the next patch version." ;;
  pending) message="Main for $commit is unfinished. Wait for it to succeed, then re-run the failed Release jobs." ;;
  *) message="Main for $commit concluded with $result. Re-run it, then re-run the failed Release jobs after it succeeds." ;;
esac
echo "::error::$message" >&2
exit 1
