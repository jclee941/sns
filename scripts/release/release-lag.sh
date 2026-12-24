#!/bin/sh
# Reports whether the worker images lag behind the source on a ref, from local Git history only.
# check-pins.sh proves the cluster runs the pinned digests; this proves the pinned digests carry the ref's
# image source. The released source is the sha named by the newest "Release <sha12>: pin worker images"
# commit (pin.sh). Commits after it count only when they change what the worker images are built from:
# src/ (except Markdown), package.json, docker/ and the pinned Bun toolchain.
#   RELEASE_CURRENT
#   RELEASE_BEHIND <released-sha> <head-sha> <count>
# Exit 1 only when the oldest unreleased commit's committer time is older than the grace; 2 for unusable history.
set -eu
grace=60
now=$(date +%s)
ref=HEAD
while [ $# -gt 0 ]; do
  case "$1" in
    --grace-minutes) grace=${2:?}; shift 2 ;;
    --now) now=${2:?}; shift 2 ;;
    --ref) ref=${2:?}; shift 2 ;;
    *) echo "usage: release-lag.sh [--grace-minutes N] [--now EPOCH_SECONDS] [--ref REF]" >&2; exit 64 ;;
  esac
done
case "$grace$now" in *[!0-9]*|'') echo "release-lag.sh: --grace-minutes and --now take whole numbers" >&2; exit 64 ;; esac

head=$(git rev-parse --verify --quiet "$ref^{commit}") || { echo "RELEASE_LAG_UNKNOWN ref" >&2; exit 2; }
named=$(git log --format=%s "$head" | sed -n 's/^Release \([0-9a-f]\{12\}\): pin worker images.*/\1/p' | head -n 1)
[ -n "$named" ] || { echo "RELEASE_LAG_UNKNOWN no_release_commit" >&2; exit 2; }
released=$(git rev-parse --verify --quiet "$named^{commit}") || { echo "RELEASE_LAG_UNKNOWN released_sha_missing" >&2; exit 2; }
git merge-base --is-ancestor "$released" "$head" || { echo "RELEASE_LAG_UNKNOWN released_not_ancestor" >&2; exit 2; }

unreleased=$(git rev-list "$released..$head" -- \
  ':(glob)src/**' ':(exclude,glob)**/*.md' package.json ':(glob)docker/**' scripts/release/toolchain.sh)
if [ -z "$unreleased" ]; then
  echo RELEASE_CURRENT
  exit 0
fi
count=$(printf '%s\n' "$unreleased" | wc -l | tr -d ' ')
oldest=$(printf '%s\n' "$unreleased" | tail -n 1)
echo "RELEASE_BEHIND $released $head $count"
[ $((now - $(git log -1 --format=%ct "$oldest"))) -gt $((grace * 60)) ] && exit 1
exit 0
