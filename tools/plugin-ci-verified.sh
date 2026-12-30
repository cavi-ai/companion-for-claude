#!/usr/bin/env bash
set -euo pipefail

repo="repos/$GITHUB_REPOSITORY"
workflow="$repo/actions/workflows/obsidian-plugin-ci.yml"
tree=$(git rev-parse --verify 'HEAD^{tree}')

verified_run() {
  local candidates run attempt
  candidates=$(gh api --paginate "$workflow/runs?$1&per_page=100" \
    --jq '.workflow_runs[] | [.id, .run_attempt] | @tsv') || return 1
  while IFS=$'\t' read -r run attempt; do
    [[ "$run" =~ ^[0-9]+$ && "$attempt" =~ ^[0-9]+$ ]] || continue
    if gh api --paginate "$repo/actions/runs/$run/attempts/$attempt/jobs?per_page=100" |
      jq -es --arg marker "Verified tree $tree" '
        any(.[] | .jobs[];
          .name == "typecheck · lint · test · build" and .conclusion == "success" and
          any(.steps[]; .name == $marker and .conclusion == "success"))
      ' >/dev/null; then
      return 0
    fi
  done <<< "$candidates"
  return 1
}

case "$1" in
  release)
    if verified_run "head_sha=$GITHUB_SHA"; then exit 0; fi
    status=""
    ;;
  main-push)
    # Main skips both verify and E2E only after the PR workflow succeeds.
    status="&status=success"
    ;;
  *) exit 2 ;;
esac

head=$(gh api --paginate "$repo/commits/$GITHUB_SHA/pulls?per_page=100" |
  jq -rs --arg commit "$GITHUB_SHA" '
    first(.[][] | select(.merged_at != null and .merge_commit_sha == $commit) | .head.sha) // empty
  ') || exit 1
[[ "$head" =~ ^[0-9a-f]{40}$ ]] || exit 1

# The PR head identifies candidate runs. The verify job records the tree it tested.
verified_run "event=pull_request&head_sha=$head$status"
