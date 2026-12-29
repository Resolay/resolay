#!/usr/bin/env bash
set -euo pipefail

workflow=${1:?}
event=${2:?}
branch=${3:?}
checks=${4:-180}
commit=${GITHUB_SHA:?}
repository=${GITHUB_REPOSITORY:?}
path=".github/workflows/$workflow"
checklist="$repository/.github/workflows/authentik-checklist.yml@$commit"

for ((check = 1; check <= checks; check++)); do
  run=$(gh api --method GET --paginate "repos/$repository/actions/workflows/$workflow/runs" \
    -f "head_sha=$commit" -f "event=$event" -f "branch=$branch" |
    jq -cs '[.[].workflow_runs[]] | max_by([.run_number, .run_attempt])')
  if [[ $run == null ]]; then
    echo missing
    exit 0
  fi
  jq -e --arg repo "$repository" --arg path "$path" --arg sha "$commit" --arg event "$event" --arg branch "$branch" '
    .repository.full_name == $repo and .head_repository.full_name == $repo and .path == $path
    and .head_sha == $sha and .event == $event and .head_branch == $branch
  ' <<< "$run" > /dev/null || { echo "::error::The checklist caller does not match $path at $commit." >&2; exit 1; }
  read -r id attempt status < <(jq -r '[.id, .run_attempt, .status] | @tsv' <<< "$run")
  job=$(gh api --paginate "repos/$repository/actions/runs/$id/attempts/$attempt/jobs" |
    jq -cs '[.[].jobs[] | select(.name == "authentik-checklist / authentik-checklist")]
      | if length > 1 then error("Multiple checklist jobs in the same attempt") else .[0] end')
  if [[ $job == null && $status == completed ]]; then
    echo missing
    exit 0
  fi
  if [[ $(jq -r .status <<< "$job") == completed ]]; then
    jq -e --arg path "$checklist" --arg sha "$commit" '
      any(.referenced_workflows[]; .path == $path and .sha == $sha)
    ' <<< "$run" > /dev/null || { echo "::error::The run did not call the checklist at $commit." >&2; exit 1; }
    jq -e --arg sha "$commit" --argjson id "$id" --argjson attempt "$attempt" '
      .head_sha == $sha and .run_id == $id and .run_attempt == $attempt and .conclusion == "success"
    ' <<< "$job" > /dev/null || { echo "::error::The checklist did not pass for $commit in run $id." >&2; exit 1; }
    echo "The checklist passed for $commit in run $id, attempt $attempt." >&2
    echo success
    exit 0
  fi
  if ((check == 1)); then echo "Waiting for the checklist in run $id." >&2; fi
  if ((check < checks)); then sleep 15; fi
done
echo "::error::Timed out waiting for the checklist for $commit." >&2
exit 1
