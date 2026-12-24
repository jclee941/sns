import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cycleEdges, cycles, fileEdges, moduleGraph } from "../shared/import-graph";
import { commentSyntax, findInFiles, formatHits, readRepoFile, REPO_ROOT, repoFiles, stripComments } from "../shared/source-scan";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// Zero-cycle invariant: never introduce static or lazy value-import cycles, and never mask a cycle with dynamic import().
const KNOWN_CYCLE_EDGES = [] as const;

const KNOWN_LAZY_CYCLE_EDGES = [] as const;

const KNOWN_LAZY_CYCLE_MEMBERS = [] as const;

const ALLOWED_COMPUTED_IMPORTS: readonly {
  readonly path: string;
  readonly pattern: RegExp;
  readonly count: number;
  readonly reason: string;
}[] = [
  { path: "src/engagement/browser-session.ts", pattern: /^import\(loaderPath\)$/u, count: 1,
    reason: "single runtime-selected browser SDK loader entry point" },
];

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await removeTempDir(dir);
});

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
}

type ComputedImportHit = { readonly path: string; readonly line: number; readonly call: string };

/** Scan every `import(...)` call site individually, catching concat/template/variable expressions missed by line regexes. */
function findComputedImports(paths: readonly string[], read: (path: string) => string = readRepoFile): ComputedImportHit[] {
  const hits: ComputedImportHit[] = [];
  for (const path of paths) {
    const stripped = stripComments(read(path), commentSyntax(path));
    const re = /(?<![.$\w])import\s*\(/gu;
    let match: RegExpExecArray | null;
    while ((match = re.exec(stripped)) !== null) {
      const start = match.index;
      const open = stripped.indexOf("(", start);
      let i = open + 1;
      let depth = 1;
      let quote = "";
      while (i < stripped.length && depth > 0) {
        const ch = stripped[i]!;
        if (quote !== "") {
          if (ch === "\\") { i += 2; continue; }
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch;
        } else if (ch === "(") {
          depth++;
        } else if (ch === ")") {
          depth--;
        }
        i++;
      }
      const call = stripped.slice(start, i);
      const inner = depth === 0 ? stripped.slice(open + 1, i - 1) : stripped.slice(open + 1);
      const isSingleStringLiteral = depth === 0 && /^\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*$/u.test(inner);
      if (!isSingleStringLiteral) {
        const line = stripped.slice(0, start).split("\n").length;
        hits.push({ path, line, call });
      }
    }
  }
  return hits;
}

/** Detect column-0 `import` declarations appearing after the first non-header top-level statement. */
function findTrailingImports(paths: readonly string[], read: (path: string) => string = readRepoFile): string[] {
  const hits: string[] = [];
  for (const path of paths) {
    const raw = read(path);
    const stripped = stripComments(raw, commentSyntax(path));
    const rawLines = raw.split("\n");
    const lines = stripped.split("\n");
    let seenNonHeader = false;
    let inHeaderStmt = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#!")) continue;
      if (inHeaderStmt) {
        if (/\bfrom\s+["'][^"']+["']\s*;?\s*$/u.test(trimmed) || /^["'][^"']+["']\s*;?\s*$/u.test(trimmed)) {
          inHeaderStmt = false;
        }
        continue;
      }
      if (/^import\b/u.test(line)) {
        if (seenNonHeader) hits.push(`${path}:${i + 1}: ${rawLines[i]!.trim()}`);
        if (!/;\s*$/u.test(trimmed) && !/\bfrom\s+["']/u.test(trimmed) && !/^import\s+["']/u.test(trimmed)) {
          inHeaderStmt = true;
        }
        continue;
      }
      if (/^export\s+(?:\*|\{|type\s+\{)/u.test(line)) {
        if (/\bfrom\s+["']/u.test(trimmed)) continue;
        let j = i;
        let reexport = false;
        while (j < lines.length && j < i + 10) {
          if (/\bfrom\s+["']/u.test(lines[j]!)) { reexport = true; break; }
          if (/[=;]/u.test(lines[j]!) && !lines[j]!.includes("from")) break;
          j++;
        }
        if (reexport) { i = j; continue; }
      }
      if (/^\S/u.test(line)) seenNonHeader = true;
    }
  }
  return hits;
}

test("import-graph parser rules, Tarjan SCCs, lazy-cycle tie detection and fail-closed resolution", async () => {
  const dir = await createTempDir("import-cycles-");
  tempDirs.push(dir);
  await writeTree(dir, {
    "package.json": '{"name":"fixture"}\n',
    "src/a.ts": [
      'import { b, type UnusedType } from "./b";',
      'import type { OnlyType } from "./only-type";',
      'export type { OnlyType } from "./only-type";',
      'import { type InlineOnly } from "./inline-type";',
      'export { type InlineOnly } from "./inline-type";',
      'import "./side-effect";',
      'export { ns } from "./reexport";',
      'export * from "./star";',
      'export * as aliased from "./star-alias.js";',
      'import { readFileSync } from "node:fs";',
      'import { test } from "bun:test";',
      'import { missingBare } from "uninstalled-bare-pkg";',
      'export type TypeQuery = import("./type-query").T;',
      '// import { ignored } from "./ignored-comment";',
      'const txt = `import { ignored } from "./ignored-template"`;',
      'const resolved = require.resolve("./non-edge");',
      'export const val = b + 1;',
    ].join("\n"),
    "src/b.ts": 'import { c } from "./c";\nexport const b = c + 1;\n',
    "src/c.ts": 'import { val } from "./a";\nexport const c = val;\n',
    "src/only-type.ts": "export type OnlyType = string;\n",
    "src/inline-type.ts": "export type InlineOnly = number;\n",
    "src/side-effect.ts": "export const side = 1;\n",
    "src/reexport.ts": "export const ns = 1;\n",
    "src/star.ts": "export const star = 1;\n",
    "src/star-alias.ts": "export const starAlias = 1;\n",
    "src/type-query.ts": "export type T = boolean;\n",
    "src/non-edge.ts": "export const nonEdge = 1;\n",
    "src/pkg/index.ts": "export const idx = 1;\n",
    "src/uses-index.ts": 'import { idx } from "./pkg";\nexport const u = idx;\n',
    // Value-syntax import used only as a type still creates a static edge (superset contract).
    "src/val-as-type.ts": 'import { star } from "./star";\nexport type LikeStar = typeof star;\n',
    // 2-cycle closed only via a lazy import, plus a static node tied into it.
    "src/lazy-p.ts": 'import { q } from "./lazy-q";\nexport const p = q;\n',
    "src/lazy-q.ts": 'export const q = 1;\nexport async function load() { return await import("./lazy-r"); }\n',
    "src/lazy-r.ts": 'import { p } from "./lazy-p";\nimport { hub } from "./lazy-hub";\nexport const r = p + hub;\n',
    "src/lazy-hub.ts": 'import { p } from "./lazy-p";\nexport const hub = p;\n',
    "src/self.ts": 'import { t as s } from "./self";\nexport const t = 1;\nexport const u = s;\n',
    "src/bad-rel.ts": 'import "./does-not-exist";\n',
    "src/bad-abs.ts": 'import "/nonexistent/import-cycles-fixture.ts";\n',
  });

  const aEdges = fileEdges(dir, "src/a.ts");
  expect(aEdges).toEqual({
    static: ["src/b.ts", "src/reexport.ts", "src/side-effect.ts", "src/star-alias.ts", "src/star.ts"],
    lazy: [],
  });
  expect(fileEdges(dir, "src/uses-index.ts")).toEqual({ static: ["src/pkg/index.ts"], lazy: [] });
  expect(fileEdges(dir, "src/val-as-type.ts")).toEqual({ static: ["src/star.ts"], lazy: [] });

  const graph = moduleGraph(dir, ["src/a.ts", "src/lazy-p.ts", "src/self.ts"]);
  // Only src/a.ts -> src/b.ts -> src/c.ts -> src/a.ts and src/self.ts are static SCCs.
  const staticSccs = cycles(graph.files, graph.staticEdges);
  expect(staticSccs).toEqual([
    ["src/a.ts", "src/b.ts", "src/c.ts"],
    ["src/self.ts"],
  ]);
  expect(cycleEdges(staticSccs, graph.staticEdges)).toEqual([
    "src/a.ts -> src/b.ts",
    "src/b.ts -> src/c.ts",
    "src/c.ts -> src/a.ts",
    "src/self.ts -> src/self.ts",
  ]);

  // Combined graph catches both lazy-r -> lazy-p cycle AND static lazy-hub pulled into the lazy cluster.
  const combinedSccs = cycles(graph.files, graph.combinedEdges);
  expect(combinedSccs).toContainEqual(["src/lazy-hub.ts", "src/lazy-p.ts", "src/lazy-q.ts", "src/lazy-r.ts"]);
  expect(cycleEdges(combinedSccs, graph.lazyEdges)).toEqual(["src/lazy-q.ts -> src/lazy-r.ts"]);

  // Unresolvable relative or absolute specifiers fail closed.
  expect(() => fileEdges(dir, "src/bad-rel.ts")).toThrow(/Unresolvable import/u);
  expect(() => fileEdges(dir, "src/bad-abs.ts")).toThrow(/Unresolvable import/u);
});

test("repo import graph has zero static or lazy value-import cycles", () => {
  const seeds = repoFiles("src/**/*.{ts,mts,js,mjs}", "deploy/**/*.{ts,mts,js,mjs}");
  const graph = moduleGraph(REPO_ROOT, seeds);

  const staticSccs = cycles(graph.files, graph.staticEdges);
  const actualStaticEdges = cycleEdges(staticSccs, graph.staticEdges);
  expect(
    actualStaticEdges,
    [
      "Value-import cycle edges mismatch.",
      "Rule: use a leaf module or `import type`, never a dynamic import.",
      "Shrink-only baseline: entries may ONLY be removed, never added.",
      `Static SCCs: ${JSON.stringify(staticSccs)}`,
    ].join("\n"),
  ).toEqual([...KNOWN_CYCLE_EDGES]);

  const combinedSccs = cycles(graph.files, graph.combinedEdges);
  const actualLazyEdges = cycleEdges(combinedSccs, graph.lazyEdges);
  expect(
    actualLazyEdges,
    [
      "Lazy-import cycle edges mismatch.",
      "Rule: use a leaf module or `import type`, never a dynamic import.",
      "Shrink-only baseline: entries may ONLY be removed, never added.",
      `Static+lazy SCCs: ${JSON.stringify(combinedSccs)}`,
    ].join("\n"),
  ).toEqual([...KNOWN_LAZY_CYCLE_EDGES]);

  const actualLazyMembers = [...new Set(combinedSccs.flat())].sort();
  expect(
    actualLazyMembers,
    [
      "Static+lazy SCC members mismatch (catches static growth of a lazily-tied cluster).",
      "Rule: use a leaf module or `import type`, never a dynamic import.",
      "Shrink-only baseline: entries may ONLY be removed, never added.",
      `Static+lazy SCCs: ${JSON.stringify(combinedSccs)}`,
    ].join("\n"),
  ).toEqual([...KNOWN_LAZY_CYCLE_MEMBERS]);
}, 60_000);

test("parser blind spots (require, createRequire, computed dynamic import) and bottom imports stay guarded", () => {
  const files = repoFiles("src/**/*.{ts,mts,cts,js,mjs,cjs}", "deploy/**/*.{ts,mts,cts,js,mjs,cjs}");

  const requireHits = findInFiles(files, /\b(?:require\s*\(|import\.meta\.require\b|createRequire\b)/u);
  expect(formatHits(requireHits), "CommonJS require/createRequire is forbidden in src/ and deploy/").toEqual([]);

  const computedImportHits = findComputedImports(files);
  const unexpected: string[] = [];
  const counts = new Map<string, number>();
  for (const hit of computedImportHits) {
    const allowed = ALLOWED_COMPUTED_IMPORTS.find(entry => entry.path === hit.path && entry.pattern.test(hit.call));
    if (allowed === undefined) unexpected.push(`${hit.path}:${hit.line}: ${hit.call}`);
    else counts.set(hit.path, (counts.get(hit.path) ?? 0) + 1);
  }
  expect(unexpected, "Unallowlisted computed import() call found").toEqual([]);
  for (const entry of ALLOWED_COMPUTED_IMPORTS) {
    expect(counts.get(entry.path) ?? 0, `Computed import() count drift in ${entry.path}`).toBe(entry.count);
  }

  expect(findComputedImports(["computed-cases.ts"], () => [
    'import type { T } from "./t";',
    'type Q = import("./type-query").T;',
    'const ok = await import("./literal");',
    '// import(ignoredInComment)',
    'const c1 = await import("./" + part);',
    'const c2 = await import(`./${part}`);',
    'const c3 = await import(modPath);',
    'const c4 = [await import("./a" + b), await import(other)];',
  ].join("\n"))).toEqual([
    { path: "computed-cases.ts", line: 5, call: 'import("./" + part)' },
    { path: "computed-cases.ts", line: 6, call: 'import(`./${part}`)' },
    { path: "computed-cases.ts", line: 7, call: 'import(modPath)' },
    { path: "computed-cases.ts", line: 8, call: 'import("./a" + b)' },
    { path: "computed-cases.ts", line: 8, call: 'import(other)' },
  ]);

  expect(
    findTrailingImports(files),
    "Move top-level `import` declarations into the file header before any non-import code",
  ).toEqual([]);
  expect(
    findTrailingImports(["trailing.ts"], () => 'import { a } from "./a";\nexport const x = 1;\nimport { b } from "./b";\n'),
  ).toEqual(['trailing.ts:3: import { b } from "./b";']);
});

test("remaining cycle members import cleanly first in isolated fresh Bun processes (no import-time TDZ)", async () => {
  const seeds = repoFiles("src/**/*.{ts,mts,js,mjs}", "deploy/**/*.{ts,mts,js,mjs}");
  const graph = moduleGraph(REPO_ROOT, seeds);
  const members = [...new Set(cycles(graph.files, graph.combinedEdges).flat())].sort();
  if (members.length === 0) return;

  const dir = await createTempDir("import-cycle-smoke-");
  tempDirs.push(dir);
  const env = {
    ...process.env,
    HOME: dir,
    SNS_ENV_PATH: join(dir, "runtime.env"),
    SNS_DATA_DIR: join(dir, "data"),
  };

  const results = await Promise.all(members.map(async member => {
    const abs = join(REPO_ROOT, member);
    const proc = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(abs)});`], {
      cwd: REPO_ROOT, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    return { member, exitCode, stderr };
  }));

  for (const result of results) {
    expect({ member: result.member, exitCode: result.exitCode, stderr: result.stderr })
      .toEqual({ member: result.member, exitCode: 0, stderr: "" });
  }
}, 60_000);
