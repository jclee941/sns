#!/bin/sh
# Open a PR for the current committed feature branch and enable squash auto-merge.
# CI "verify" must pass before GitHub merges; the merge to main then triggers the release workflow.
set -eu

branch=$(GIT_MASTER=1 git rev-parse --abbrev-ref HEAD)
if [ "$branch" = main ] || [ "$branch" = HEAD ]; then
  echo "pr.sh: refusing to run on '$branch'; switch to a feature branch" >&2
  exit 1
fi
if [ -n "$(GIT_MASTER=1 git status --porcelain)" ]; then
  echo "pr.sh: working tree is dirty; commit or stash first" >&2
  exit 1
fi
if [ -z "$(GIT_MASTER=1 git log origin/main..HEAD --oneline)" ]; then
  echo "pr.sh: no commits ahead of origin/main" >&2
  exit 1
fi

title=$(GIT_MASTER=1 git log -1 --format=%s)
body=$(GIT_MASTER=1 git log origin/main..HEAD --format='- %s')

GIT_MASTER=1 git push --set-upstream origin "$branch"
url=$(gh pr create --base main --head "$branch" --title "$title" --body "$body")
gh pr merge "$url" --auto --squash --delete-branch
sh "$(dirname "$0")/prune-merged.sh" || echo "pr.sh: merged-branch cleanup failed" >&2
echo "$url"
