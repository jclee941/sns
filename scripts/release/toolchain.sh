#!/bin/sh
# Installs the exact Bun binary the worker images ship into DIRECTORY and proves it is that binary.
# Production stays on the released 1.4.2 build; a newer Bun on the build host must never reach an image.
set -eu
dest=${1:?usage: toolchain.sh DIRECTORY}
version=1.4.2
archive_sha256=36368faef7527875d5ffa52e53cd48021741f2a83eb6208a8dd64068d422a913
binary_sha256=a83d263767d839e4d2649ca8e35d07159c7afc99afdc96d731ced29e056dda0c
url=https://github.com/oven-sh/bun/releases/download/bun-v$version/bun-linux-x64.zip
digest() { sha256sum "$1" | cut -c1-64; }
cache_dir=${SNS_TOOLCHAIN_CACHE:-${TMPDIR:-/tmp}/sns-toolchain-cache}
cached="$cache_dir/bun-$version-$binary_sha256"

mkdir -p "$dest"
if [ ! -x "$dest/bun" ] || [ "$(digest "$dest/bun")" != "$binary_sha256" ]; then
  if [ -f "$cached" ] && [ "$(digest "$cached")" = "$binary_sha256" ]; then
    install -m 0755 "$cached" "$dest/bun"
  else
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    python3 - "$url" "$work/bun.zip" <<'PY'
import sys, urllib.request
urllib.request.urlretrieve(sys.argv[1], sys.argv[2])
PY
    [ "$(digest "$work/bun.zip")" = "$archive_sha256" ] || { echo BUN_ARCHIVE_MISMATCH >&2; exit 1; }
    python3 - "$work/bun.zip" "$work" <<'PY'
import sys, zipfile
zipfile.ZipFile(sys.argv[1]).extract("bun-linux-x64/bun", sys.argv[2])
PY
    install -m 0755 "$work/bun-linux-x64/bun" "$dest/bun"
    if [ "$(digest "$dest/bun")" = "$binary_sha256" ] && mkdir -p "$cache_dir" 2>/dev/null; then
      tmp_cache="$cache_dir/.bun.$$"
      if install -m 0755 "$dest/bun" "$tmp_cache" 2>/dev/null; then
        mv -f "$tmp_cache" "$cached" 2>/dev/null || rm -f "$tmp_cache"
      fi
    fi
  fi
fi
[ "$(digest "$dest/bun")" = "$binary_sha256" ] || { echo BUN_BINARY_MISMATCH >&2; exit 1; }
[ "$("$dest/bun" --version)" = "$version" ] || { echo BUN_VERSION_MISMATCH >&2; exit 1; }
"$dest/bun" -e 'if (typeof Bun.cron !== "function") process.exit(1)' || { echo BUN_CRON_MISSING >&2; exit 1; }
printf 'BUN_TOOLCHAIN_OK %s %s\n' "$version" "$binary_sha256"
