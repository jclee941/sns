#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="${1:?Usage: bash docker/build-render-worker.sh IMAGE}"
bun_binary="$(readlink -f "$(command -v bun)")"
bun -e 'if (typeof Bun.cron !== "function") { console.error("Render worker requires Bun.cron"); process.exit(1); }'
context="$(mktemp -d)"
trap 'rm -rf "$context"' EXIT

mkdir -p "$context/runtime" "$context/app"
cp "$bun_binary" "$context/runtime/bun"
cp "$root/package.json" "$context/app/"
cp -a "$root/src" "$context/app/"

docker build -f "$root/docker/render-worker.Dockerfile" -t "$image" "$context"
