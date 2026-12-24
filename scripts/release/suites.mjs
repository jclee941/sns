// Discover exact test files, so operational scripts and dependency tests never enter the gate.
// The directories in suites-browser.txt also run whole inside the built API image (release.mjs); on the host only the
// exact suites-excluded.txt paths stay out, so the browser-free files of those directories are gated on every PR.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const lines = path => readFileSync(path, "utf8")
  .split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#"));

export function discoverHostSuites(root = resolve(import.meta.dir, "../..")) {
  const excluded = lines(resolve(import.meta.dir, "suites-excluded.txt"));
  const tests = [...new Bun.Glob("tests/evidence/**/*.test.ts").scanSync({ cwd: root, onlyFiles: true })]
    .filter(path => !path.split("/").includes("node_modules")).map(path => `./${path}`).sort();
  for (const path of excluded) {
    if (!tests.includes(path)) throw new Error(`Stale release exclusion: ${path}`);
  }
  const suites = tests.filter(path => !excluded.includes(path));
  if (!suites.length) throw new Error("Release test discovery found no host tests");
  return suites;
}

if (import.meta.main) console.log(discoverHostSuites().join("\n"));
