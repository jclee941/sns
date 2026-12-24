#!/bin/sh
# Stages the browser SDK into DIRECTORY, laid out like /opt/sns-browser in the browser worker image.
# The SDK is not in Git and is not installed on the runner. Its four reviewed assets are copied out of the
# browser-worker image this repository currently pins and must match docker/browser-worker-sdk.sha256 byte
# for byte; the loader is this commit's docker/browser-worker-loader.mjs.
set -eu
dest=${1:?usage: sdk.sh DIRECTORY}
root=$(cd "$(dirname "$0")/../.." && pwd)
digest=$(awk '
  $1 == "-" && $2 == "name:" { current = $3 }
  $1 == "digest:" && current == "ghcr.io/jclee941/sns/browser-worker" { print $2 }' "$root/deploy/k3s/kustomization.yaml")
printf '%s' "$digest" | grep -Eq '^sha256:[0-9a-f]{64}$' || { echo BROWSER_SDK_IMAGE_NOT_PINNED >&2; exit 1; }
image=ghcr.io/jclee941/sns/browser-worker@$digest

rm -rf "$dest"
mkdir -p "$dest/runtime" "$dest/scripts"
# The Docker image store is shared: remove the image afterwards only if this run pulled it.
pulled=false
docker image inspect "$image" >/dev/null 2>&1 || pulled=true
docker pull --quiet "$image" >/dev/null
id=$(docker create "$image")
cleanup() {
  docker rm --force "$id" >/dev/null 2>&1 || true
  [ "$pulled" = false ] || docker image rm "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker cp "$id:/opt/sns-browser/runtime/omowright" "$dest/runtime/"
docker cp "$id:/opt/sns-browser/scripts/browser-engine-guard.mjs" "$dest/scripts/"
(cd "$dest" && sha256sum --check --quiet "$root/docker/browser-worker-sdk.sha256") || { echo BROWSER_SDK_MISMATCH >&2; exit 1; }
cp "$root/docker/browser-worker-loader.mjs" "$dest/scripts/omowright.mjs"
printf 'BROWSER_SDK_OK %s\n' "$image"
