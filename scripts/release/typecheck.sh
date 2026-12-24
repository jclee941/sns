#!/bin/sh
# Type-checks the production project and the project of every release-gate suite that has its own
# tsconfig.json, with one pinned TypeScript. Standard suite tsconfigs share one consolidated tsc
# invocation for speed while custom-option suites keep their own isolated tsc invocations.
set -eu
cd "$(dirname "$0")/../.."
root=$(pwd)
tmpdir=$(mktemp -d)
trap 'rm -rf "$tmpdir"' EXIT
outputs="$tmpdir/outputs"
mkdir "$outputs"

# Partition projects: root tsconfig.json stays isolated; standard identical-config suites combine into
# one temporary tsconfig.suites.json; suites with custom compilerOptions/extends stay isolated.
bun -e '
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { discoverHostSuites } from "./scripts/release/suites.mjs";

const root = process.argv[1];
const tmpdir = process.argv[2];
const browser = readFileSync(join(root, "scripts/release/suites-browser.txt"), "utf8")
  .split("\n").map(line => line.trim()).filter(Boolean).map(path => path.endsWith(".test.ts") ? dirname(path) : path);
const suiteDirs = [...new Set([...discoverHostSuites(root).map(path => dirname(path)), ...browser])].sort();

const stdIncludes = new Set<string>();
const groupedProjects: string[] = [];
const specialProjects: string[] = [];

for (const dir of suiteDirs) {
  const rel = `${dir}/tsconfig.json`;
  const full = join(root, rel);
  if (!existsSync(full)) continue;
  const cfg = JSON.parse(readFileSync(full, "utf8"));
  const keys = Object.keys(cfg);
  const exclude = Array.isArray(cfg.exclude) ? cfg.exclude : [];
  if (
    keys.every(k => k === "extends" || k === "include" || k === "exclude") &&
    cfg.extends === "../../../tsconfig.json" &&
    Array.isArray(cfg.include) && cfg.include.length > 0 &&
    exclude.length === 0
  ) {
    groupedProjects.push(rel);
    for (const inc of cfg.include) stdIncludes.add(resolve(root, dir, inc));
  } else {
    specialProjects.push(rel);
  }
}

const jobs: string[] = ["1 tsconfig.json single"];
let nextIndex = 2;
if (groupedProjects.length > 0) {
  const suitesConfig = join(tmpdir, "tsconfig.suites.json");
  writeFileSync(suitesConfig, JSON.stringify({
    extends: join(root, "tsconfig.json"),
    compilerOptions: { typeRoots: [join(root, "node_modules/@types")] },
    include: [...stdIncludes].sort(),
  }) + "\n");
  jobs.push(`${nextIndex++} ${suitesConfig} grouped`);
}
for (const proj of specialProjects) jobs.push(`${nextIndex++} ${proj} single`);

writeFileSync(join(tmpdir, "jobs"), jobs.join("\n") + "\n");
writeFileSync(join(tmpdir, "grouped-projects"), groupedProjects.map(p => `${p}\n`).join(""));
' "$root" "$tmpdir"

# Prefer the workspace-pinned TypeScript@5.9.3 from package.json/bun.lock, falling back to cache or on-demand install.
cache_root=${SNS_TYPECHECK_CACHE:-${TMPDIR:-/tmp}/sns-tsc-cache}
cached_ts="$cache_root/typescript-5.9.3"
if [ -f "$root/node_modules/typescript/bin/tsc" ] &&
  grep -Eq '"version":[[:space:]]*"5\.9\.3"' "$root/node_modules/typescript/package.json" 2>/dev/null; then
  tsc="$root/node_modules/typescript/bin/tsc"
elif [ -f "$cached_ts/node_modules/typescript/bin/tsc" ] &&
  grep -Eq '"version":[[:space:]]*"5\.9\.3"' "$cached_ts/node_modules/typescript/package.json" 2>/dev/null; then
  tsc="$cached_ts/node_modules/typescript/bin/tsc"
else
  mkdir "$tmpdir/ts"
  printf '{"private":true}\n' > "$tmpdir/ts/package.json"
  bun add --cwd "$tmpdir/ts" --exact typescript@5.9.3 > "$tmpdir/ts/install.log" 2>&1 || { cat "$tmpdir/ts/install.log" >&2; exit 1; }
  tsc="$tmpdir/ts/node_modules/typescript/bin/tsc"
  [ -f "$tsc" ] || { echo "TYPECHECK_FAILED typescript@5.9.3 was not installed" >&2; exit 1; }
  if [ ! -e "$cached_ts" ] && mkdir -p "$cache_root" 2>/dev/null; then
    tmp_cache="$cache_root/.ts.$$"
    if cp -a "$tmpdir/ts" "$tmp_cache" 2>/dev/null; then
      mv -nT "$tmp_cache" "$cached_ts" 2>/dev/null || rm -rf "$tmp_cache" 2>/dev/null || true
    fi
  fi
fi

# Each tsc loads the whole src/ graph, so run up to a third of the cores (at least one). TYPECHECK_JOBS overrides.
jobs=${TYPECHECK_JOBS:-$(( $(nproc) / 3 ))}
[ "$jobs" -ge 1 ] 2>/dev/null || jobs=1

export tmpdir tsc
status=0
xargs -P "$jobs" -n 3 sh -c '
  index=$1
  project=$2
  kind=$3
  if bun "$tsc" --project "$project" --pretty false > "$tmpdir/outputs/$index" 2>&1; then
    if [ "$kind" = "grouped" ]; then
      while IFS= read -r suite_project; do
        printf "TYPECHECK_OK %s\n" "$suite_project"
      done < "$tmpdir/grouped-projects" >> "$tmpdir/outputs/$index"
    else
      printf "TYPECHECK_OK %s\n" "$project" >> "$tmpdir/outputs/$index"
    fi
  else
    result=$?
    if [ "$kind" = "grouped" ]; then
      printf "TYPECHECK_FAILED %s\n" "$project" >> "$tmpdir/outputs/$index"
    else
      printf "TYPECHECK_FAILED %s\n" "$project" >> "$tmpdir/outputs/$index"
    fi
    exit "$result"
  fi
  ' sh < "$tmpdir/jobs" || status=1

while read -r index project kind; do
  output="$tmpdir/outputs/$index"
  if [ -f "$output" ]; then
    cat "$output"
    case "$(tail -n 1 "$output")" in
      "TYPECHECK_FAILED "*) status=1 ;;
    esac
  else
    printf 'TYPECHECK_FAILED %s\n' "$project" >&2
    status=1
  fi
done < "$tmpdir/jobs"
exit "$status"
