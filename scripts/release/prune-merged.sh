#!/bin/sh
# Delete local and origin branches whose pull request already merged into main.
# A branch goes only when its tip is the merged PR head (or an ancestor of it), or, for a
# local branch whose upstream is gone, when every file it changed already matches origin/main.
# Anything else, such as commits pushed after the merge, is kept and listed.
# The checked-out branch is judged the same way: once it is merged and the working tree is clean,
# the script moves to main, fast-forwards it and deletes the branch, so the last merged branch does not linger.
set -eu

g() { GIT_MASTER=1 git "$@"; }

g fetch --prune --quiet origin
current=$(g rev-parse --abbrev-ref HEAD)
merged=$(gh pr list --state merged --base main --limit 300 --json headRefName,headRefOid \
  --jq '.[] | "\(.headRefName) \(.headRefOid)"')

in_merged_pr() {
  head=$(printf '%s\n' "$merged" | awk -v b="$1" '$1 == b { print $2; exit }')
  [ -n "$head" ] && { [ "$2" = "$head" ] || g merge-base --is-ancestor "$2" "$head" 2>/dev/null; }
}

covered_by_main() {
  base=$(g merge-base origin/main "$1") || return 1
  g diff --quiet "$base" "$1" && return 1
  g diff --no-renames --name-only -z "$base" "$1" |
    GIT_MASTER=1 xargs -0 -r git --literal-pathspecs diff --quiet "$1" origin/main --
}

if [ "$current" != main ] && [ "$current" != HEAD ]; then
  tip=$(g rev-parse HEAD)
  gone=$(g for-each-ref --format='%(upstream:track)' "refs/heads/$current")
  if in_merged_pr "$current" "$tip" || { [ "$gone" = "[gone]" ] && covered_by_main "$tip"; }; then
    if [ -n "$(g status --porcelain)" ]; then
      echo "kept local $current: checked out with uncommitted changes" >&2
    elif g switch --quiet main; then
      current=main
      g merge --quiet --ff-only origin/main || echo "main is not a fast-forward of origin/main" >&2
    fi
  fi
fi

for ref in $(g for-each-ref --format='%(refname:lstrip=2)' refs/heads); do
  [ "$ref" = main ] || [ "$ref" = "$current" ] && continue
  tip=$(g rev-parse "refs/heads/$ref")
  gone=$(g for-each-ref --format='%(upstream:track)' "refs/heads/$ref")
  if in_merged_pr "$ref" "$tip" || { [ "$gone" = "[gone]" ] && covered_by_main "$tip"; }; then
    g branch -D --quiet "$ref" && echo "deleted local $ref"
  elif [ "$gone" = "[gone]" ]; then
    echo "kept local $ref: upstream gone but changes are not all in origin/main" >&2
  fi
done

for ref in $(g for-each-ref --format='%(refname:lstrip=3)' refs/remotes/origin); do
  [ "$ref" = main ] || [ "$ref" = HEAD ] && continue
  tip=$(g rev-parse "refs/remotes/origin/$ref")
  if in_merged_pr "$ref" "$tip"; then
    g push --quiet origin --delete "$ref" && echo "deleted origin/$ref"
  elif printf '%s\n' "$merged" | awk -v b="$ref" '$1 == b { f = 1 } END { exit !f }'; then
    echo "kept origin/$ref: commits after its merged PR" >&2
  fi
done
