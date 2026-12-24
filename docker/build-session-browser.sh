#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="${1:?Usage: bash docker/build-session-browser.sh IMAGE}"
docker build -t "$image" "$root/docker/session-browser"
