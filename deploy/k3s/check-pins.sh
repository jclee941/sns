#!/bin/sh
# K3s is the sole deployment pin authority. Every runtime image must occur once with an immutable digest.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
k3s="$root/deploy/k3s/kustomization.yaml"
k3s_pin() {
  awk -v name="ghcr.io/jclee941/sns/$1" '
    $1 == "-" && $2 == "name:" { current = $3 }
    $1 == "digest:" && current == name { print $2 }' "$k3s"
}
status=0
for image in worker render-worker browser-worker session-browser; do
  have=$(k3s_pin "$image")
  count=$(awk -v name="ghcr.io/jclee941/sns/$image" '$1 == "-" && $2 == "name:" && $3 == name { n++ } END { print n+0 }' "$k3s")
  if [ "$count" -ne 1 ] || [ "$(printf '%s\n' "$have" | wc -l)" -ne 1 ] ||
      ! printf '%s\n' "$have" | grep -Eq '^sha256:[0-9a-f]{64}$'; then
    printf 'K3S_PIN_INVALID %s digest=%s\n' "$image" "${have:-missing}" >&2
    status=1
  fi
done
[ "$status" -ne 0 ] || printf 'K3S_PINS_VALID\n'
exit "$status"
