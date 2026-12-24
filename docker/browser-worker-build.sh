#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="${1:?Usage: SNS_BROWSER_SDK_ROOT=/installed/browser/skill bash docker/browser-worker-build.sh IMAGE}"
sdk="${SNS_BROWSER_SDK_ROOT:?Set SNS_BROWSER_SDK_ROOT to the installed browser skill directory}"
bun_binary="$(readlink -f "$(command -v bun)")"
bun -e 'if (typeof Bun.cron !== "function") { console.error("Browser worker requires Bun.cron"); process.exit(1); }'
# The installed, already-verified SDK is copied verbatim; no package install, browser or profile enters the context.
(cd "$sdk" && sha256sum --check "$root/docker/browser-worker-sdk.sha256")
context="$(mktemp -d)"
trap 'rm -rf "$context"' EXIT

mkdir -p "$context/runtime" "$context/app" "$context/browser/runtime/omowright" "$context/browser/scripts"
cp "$bun_binary" "$context/runtime/bun"
cp "$root/package.json" "$context/app/"
cp -a "$root/src" "$context/app/"
for file in index.js page-bundle.js manifest.json; do
  cp "$sdk/runtime/omowright/$file" "$context/browser/runtime/omowright/$file"
done
cp "$sdk/scripts/browser-engine-guard.mjs" "$context/browser/scripts/"
cp "$root/docker/browser-worker-loader.mjs" "$context/browser/scripts/omowright.mjs"
cp "$root/docker/browser-worker-sdk.sha256" "$context/browser/sdk.sha256"
(cd "$context/browser" && sha256sum --check sdk.sha256)

docker build -f "$root/docker/browser-worker.Dockerfile" -t "$image" "$context"
