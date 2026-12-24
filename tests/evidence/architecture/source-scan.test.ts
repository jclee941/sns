import { expect, test } from "bun:test";
import { commentSyntax, findInFiles, formatHits, repoFiles, stripComments } from "../shared/source-scan";

// The guards in this suite are only as precise as the comment stripper, so its edge cases are pinned here.

test("JS comments are blanked in place while strings, templates and regex literals keep their text", () => {
  const source = [
    'const url = "https://cliproxy.example/v1"; // trailing note',
    "/* block",
    "   still block */ const kept = 1;",
    "const quote = /[\"'`]/u; // after a regex with quotes",
    "const ratio = total / count; // a division, not a regex",
    "const nested = `a ${`b ${'c // not a comment'}`} d`; /* tail */",
    "const slash = /\\/\\//u.test(path);",
    "return /x/.test(value) // keyword before a regex",
  ].join("\n");
  const stripped = stripComments(source, "js");
  const lines = stripped.split("\n");
  expect(lines).toHaveLength(8);
  expect(stripped.length).toBe(source.length);
  expect(lines[0]!.trimEnd()).toBe('const url = "https://cliproxy.example/v1";');
  expect(lines[1]!.trim()).toBe("");
  expect(lines[2]!.trim()).toBe("const kept = 1;");
  expect(lines[3]!.trimEnd()).toBe("const quote = /[\"'`]/u;");
  expect(lines[4]!.trimEnd()).toBe("const ratio = total / count;");
  expect(lines[5]!.trimEnd()).toBe("const nested = `a ${`b ${'c // not a comment'}`} d`;");
  expect(lines[6]).toBe("const slash = /\\/\\//u.test(path);");
  expect(lines[7]!.trimEnd()).toBe("return /x/.test(value)");
});

test("characters outside the BMP before a comment do not shift the blanked range", () => {
  const source = 'const label = "축하 🎉"; // note\nconst next = 2; /* end */';
  expect(stripComments(source, "js").split("\n").map(line => line.trimEnd()))
    .toEqual(['const label = "축하 🎉";', "const next = 2;"]);
});

test("hash comments are blanked outside quotes and only at a word boundary", () => {
  const source = ['# heading', 'run: echo "#not a comment" # note', "url: https://example.test/#anchor", "x: 1 # tail"].join("\n");
  expect(stripComments(source, "hash").split("\n").map(line => line.trimEnd()))
    .toEqual(["", 'run: echo "#not a comment"', "url: https://example.test/#anchor", "x: 1"]);
});

test("comment syntax follows the file kind", () => {
  expect(["a.ts", "b.mjs", "c.sh", "d.yaml", "docker/api.Dockerfile", "docker/Dockerfile", "e.md", "f.json"].map(commentSyntax))
    .toEqual(["js", "js", "hash", "hash", "hash", "hash", "none", "none"]);
});

test("repository scans report path:line and skip installed dependencies", () => {
  const files = repoFiles("tests/evidence/shared/*.ts", "tests/evidence/threads-mcp/**/*.ts");
  expect(files).toContain("tests/evidence/shared/source-scan.ts");
  expect(files.some(path => path.includes("node_modules"))).toBe(false);
  const hits = findInFiles(["tests/evidence/shared/source-scan.ts"], /^export const REPO_ROOT\b/u);
  expect(formatHits(hits)).toEqual([expect.stringMatching(/^tests\/evidence\/shared\/source-scan\.ts:\d+: export const REPO_ROOT/u)]);
});
