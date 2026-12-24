#!/bin/sh
# Writes the three published worker digests into deploy/k3s/kustomization.yaml (what Argo CD syncs).
# With --commit it commits only that file and pushes, but only when main is still the commit the
# images were built from. When main moved, the pin is re-applied on the new head if nothing that a
# release builds changed in between; otherwise the run fails (exit 3) so no release ends green undeployed.
# A release whose images came out byte-identical still pushes its (empty) "Release <sha>" commit: that commit
# is the only record release-lag.sh reads, and without it the source stays RELEASE_BEHIND forever.
set -eu
commit=false
if [ "${1:-}" = --commit ]; then commit=true; shift; fi
worker=${1:-}
browser=${2:-}
render=${3:-}
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
valid() { printf '%s' "$2" | grep -Eq "^ghcr\.io/jclee941/sns/$1@sha256:[0-9a-f]{64}\$"; }
if ! valid worker "$worker" || ! valid browser-worker "$browser" || ! valid render-worker "$render"; then
  echo "usage: pin.sh [--commit] ghcr.io/jclee941/sns/worker@sha256:... ghcr.io/jclee941/sns/browser-worker@sha256:... ghcr.io/jclee941/sns/render-worker@sha256:..." >&2
  exit 64
fi

sh deploy/k3s/check-pins.sh
manifest=deploy/k3s/kustomization.yaml
pin_k3s() {
  awk -v name="ghcr.io/jclee941/sns/$1" -v digest="$2" '
    $1 == "-" && $2 == "name:" { current = $3 }
    $1 == "digest:" && current == name { sub(/sha256:[0-9a-f]+/, digest) }
    { print }' deploy/k3s/kustomization.yaml > deploy/k3s/kustomization.yaml.new
  mv deploy/k3s/kustomization.yaml.new deploy/k3s/kustomization.yaml
}
pin_all() {
  pin_k3s worker "${worker##*@}"
  pin_k3s render-worker "${render##*@}"
  pin_k3s browser-worker "${browser##*@}"
  sh deploy/k3s/check-pins.sh
}
pin_all

pins=RELEASE_PINS_WRITTEN
if git diff --quiet -- deploy/k3s/kustomization.yaml; then pins=RELEASE_PINS_UNCHANGED; fi
[ "$commit" = true ] || { echo "$pins"; exit 0; }

built=${GITHUB_SHA:?GITHUB_SHA names the commit the images were built from}
subject="Release $(printf '%s' "$built" | cut -c1-12): pin worker images [skip ci]"
git fetch --quiet origin main
head=$(git rev-parse FETCH_HEAD)
if [ "$head" != "$built" ]; then
  git checkout --quiet -- "$manifest"
  changed=$(git diff --name-only "$built" "$head")
  # Keep this list identical to the release workflow's push paths.
  while IFS= read -r path; do
    case "$path" in
      *.md) continue ;;
      src/*|tests/*|package.json|bun.lock|docker/*|scripts/release/*|.github/workflows/release.yml|.github/actions/verify/*)
        # Nothing of this release was left to deploy; the superseding release records itself.
        [ "$pins" = RELEASE_PINS_WRITTEN ] || { echo RELEASE_PINS_UNCHANGED; exit 0; }
        echo "RELEASE_SUPERSEDED_UNPINNED $path" >&2
        exit 3 ;;
    esac
  done <<EOF
$changed
EOF
  git checkout --quiet --detach "$head"
  pin_all
fi
git add deploy/k3s/kustomization.yaml
result=RELEASE_PINNED
if git diff --cached --quiet -- "$manifest"; then
  result=RELEASE_PINS_UNCHANGED
  # A re-run of an already recorded release adds nothing.
  [ "$(git log -1 --format=%s)" != "$subject" ] || { echo "$result"; exit 0; }
fi
git -c user.name=sns-release -c user.email=sns-release@users.noreply.github.com \
  commit --quiet --allow-empty -m "$subject"
git push --quiet origin HEAD:main
echo "$result $(git rev-parse HEAD)"
