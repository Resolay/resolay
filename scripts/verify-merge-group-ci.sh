#!/usr/bin/env bash
set -euo pipefail

commit=${GITHUB_SHA:?}
repository=${GITHUB_REPOSITORY:?}
output=${GITHUB_OUTPUT:?}
max_age=${MAX_AGE_SECONDS:-1800}
now=${NOW_EPOCH:-$(date +%s)}
if ! [[ $max_age =~ ^[1-9][0-9]*$ && $now =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::MAX_AGE_SECONDS and NOW_EPOCH must be positive whole numbers." >&2
  exit 1
fi

run_ci() {
  echo "verified=false" >> "$output"
  echo "::$1::CI runs for $commit: $2"
  exit 0
}

[ "${GITHUB_RUN_ATTEMPT:?}" = 1 ] || run_ci notice "this is a re-run."
git rev-parse --verify --quiet HEAD^1 > /dev/null || run_ci notice "the commit has no parent here."
git diff --quiet HEAD^1 HEAD -- .github/workflows/main.yml .github/workflows/ci.yml ||
  run_ci notice "the Main or CI workflow changed."
if ! before=$(git show HEAD^1:package.json | jq -er .version) ||
  ! after=$(git show HEAD:package.json | jq -er .version); then
  run_ci warning "could not read the version in package.json."
fi
[ "$before" = "$after" ] || run_ci notice "the version changed."

if ! result=$(
  gh api --method GET --paginate "repos/$repository/actions/workflows/ci.yml/runs" \
    -f "head_sha=$commit" -f event=merge_group |
    jq -ers --arg commit "$commit" --arg repo "$repository" \
      --argjson now "$now" --argjson max_age "$max_age" '
      [.[].workflow_runs[] | select(
        .head_sha == $commit and .event == "merge_group"
        and .path == ".github/workflows/ci.yml"
        and .repository.full_name == $repo and .head_repository.full_name == $repo
        and (.head_branch | type == "string" and startswith("gh-readonly-queue/main/"))
      )]
      | max_by([.run_number, .run_attempt])
      | if . == null then "missing"
        elif .status != "completed" then "unfinished"
        elif .conclusion != "success" then "unsuccessful"
        elif $now - (.updated_at | fromdateiso8601) | . < -60 or . > $max_age then "outdated"
        else ["success", .id, .run_attempt] | @tsv end'
); then
  run_ci warning "could not read its merge queue run."
fi

read -r result run attempt <<< "$result"
[ "$result" = success ] || run_ci notice "its merge queue run is $result."

gh api --method GET --paginate "repos/$repository/actions/runs/$run/jobs" -f filter=latest |
  jq -es --arg commit "$commit" --argjson run "$run" --argjson attempt "$attempt" '
    [.[].jobs[]]
    | all(.[]; .head_sha == $commit and .run_id == $run
        and (0 < .run_attempt and .run_attempt <= $attempt)
        and .status == "completed" and .conclusion == "success")
      and (["check", "e2e", "image"] - map(.name) == [])
  ' > /dev/null || run_ci warning "could not confirm every job of merge queue run $run."

echo "verified=true" >> "$output"
echo "::notice::Every CI job passed for $commit in merge queue run $run."
