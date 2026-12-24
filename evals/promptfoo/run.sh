#!/usr/bin/env bash
set -euo pipefail
export PROMPTFOO_DISABLE_TELEMETRY=1
export PROMPTFOO_DISABLE_UPDATE=1
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$DIR/results"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$DIR/results/eval-${TS}.json"
cd "$DIR"
promptfoo eval -c "$DIR/promptfooconfig.yaml" --no-cache -o "$OUT" "$@"
echo "Saved result: $OUT"
