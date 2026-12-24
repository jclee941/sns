// Source-scan helpers for the architecture guard suite (tests/evidence/architecture/). A guard lists repository files
// by glob, removes comments while keeping every line in place, and reports each forbidden match as path:line, so
// a consolidated helper or a single source of truth cannot be silently re-implemented elsewhere.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Repository root: tests/evidence/shared is three levels below it. */
export const REPO_ROOT = join(import.meta.dir, "../../..");

/** Installed dependencies, Git internals and agent-local state (including nested agent worktrees) are never scanned. */
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".omo", ".claude"]);

/** Repo-relative POSIX paths matching any glob (relative to REPO_ROOT), deduplicated and sorted. */
export function repoFiles(...globs: readonly string[]): string[] {
  const found = new Set<string>();
  for (const glob of globs) {
    for (const path of new Bun.Glob(glob).scanSync({ cwd: REPO_ROOT, onlyFiles: true, dot: true })) {
      if (!path.split("/").some(part => SKIPPED_DIRECTORIES.has(part))) found.add(path);
    }
  }
  return [...found].sort();
}

/** UTF-8 text of a repo-relative path. */
export const readRepoFile = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");

export type CommentSyntax = "js" | "hash" | "none";

/** The comment syntax of a path: JS/TS sources, hash-commented shell/YAML/Dockerfiles, or none (Markdown, JSON). */
export function commentSyntax(path: string): CommentSyntax {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (/\.(?:[cm]?[jt]s|tsx|jsx)$/u.test(name)) return "js";
  if (/\.(?:sh|ya?ml|toml)$/u.test(name) || /(?:^|\.)Dockerfile(?:\.|$)/u.test(name)) return "hash";
  return "none";
}

/** Keywords after which a `/` starts a regular expression literal rather than a division. */
const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "do", "else", "in", "of", "void", "yield", "await",
  "delete", "instanceof", "new", "throw"]);
/** Punctuation after which a `/` starts a regular expression literal. */
const REGEX_AFTER_PUNCTUATION = new Set([..."(,=:[!&|?{};~^%*+-<>"]);

/** JavaScript/TypeScript source with every comment replaced by spaces. Newlines, strings, template literals and
 *  regular expression literals are kept, so line numbers and literal contents are unchanged. */
function stripJsComments(source: string): string {
  const out = source.split(""); // UTF-16 code units, matching the indices used below
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  /** Brace depth of each open template substitution (`${`), innermost last. */
  const substitutions: number[] = [];
  let depth = 0;
  let previous = ""; // last significant code character
  let word = ""; // identifier ending at `previous`, if any
  let gap = false; // whitespace seen since `previous`
  let i = 0;
  const identifier = (char: string) => /[A-Za-z0-9_$]/u.test(char);
  const significant = (char: string) => {
    word = identifier(char) ? (!gap && identifier(previous) ? word + char : char) : "";
    previous = char;
    gap = false;
  };
  /** Scan a template literal body from just after its opening backtick (or a closing substitution brace). */
  const template = () => {
    while (i < source.length) {
      const char = source[i]!;
      if (char === "\\") { i += 2; continue; }
      if (char === "`") { i++; significant("`"); return; }
      if (char === "$" && source[i + 1] === "{") { i += 2; substitutions.push(depth); depth++; significant("{"); return; }
      i++;
    }
  };
  while (i < source.length) {
    const char = source[i]!;
    const next = source[i + 1];
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (char === "'" || char === '"') {
      i++;
      while (i < source.length && source[i] !== char && source[i] !== "\n") i += source[i] === "\\" ? 2 : 1;
      i++;
      significant(char);
      continue;
    }
    if (char === "`") { i++; template(); continue; }
    if (char === "{") { depth++; i++; significant(char); continue; }
    if (char === "}") {
      if (substitutions.length > 0 && substitutions[substitutions.length - 1] === depth - 1) {
        substitutions.pop();
        depth--;
        i++;
        template();
        continue;
      }
      depth--;
      i++;
      significant(char);
      continue;
    }
    if (char === "/" && (previous === "" || REGEX_AFTER_PUNCTUATION.has(previous) || REGEX_AFTER_WORD.has(word))) {
      i++;
      let inClass = false;
      while (i < source.length && source[i] !== "\n") {
        const current = source[i]!;
        if (current === "\\") { i += 2; continue; }
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) break;
        i++;
      }
      i++;
      while (i < source.length && /[a-z]/u.test(source[i]!)) i++;
      significant("/");
      continue;
    }
    if (/\s/u.test(char)) gap = true;
    else significant(char);
    i++;
  }
  return out.join("");
}

/** Shell, YAML or Dockerfile text with `#` comments (at line start or after whitespace, outside quotes) blanked. */
function stripHashComments(source: string): string {
  return source.split("\n").map(line => {
    let quote = "";
    for (let k = 0; k < line.length; k++) {
      const char = line[k]!;
      if (quote !== "") {
        if (char === "\\" && quote === '"') k++;
        else if (char === quote) quote = "";
      } else if (char === "'" || char === '"') quote = char;
      else if (char === "#" && (k === 0 || /\s/u.test(line[k - 1]!))) return line.slice(0, k) + " ".repeat(line.length - k);
    }
    return line;
  }).join("\n");
}

/** Text with the comments of its syntax blanked; line and column positions are preserved. */
export function stripComments(source: string, syntax: CommentSyntax): string {
  if (syntax === "js") return stripJsComments(source);
  if (syntax === "hash") return stripHashComments(source);
  return source;
}

export type SourceHit = { readonly path: string; readonly line: number; readonly text: string };

/** Every line of the given files whose comment-stripped text matches `pattern` (or the raw text with
 *  `comments: "keep"`). `text` is the original trimmed line, for a readable assertion message. */
export function findInFiles(paths: readonly string[], pattern: RegExp,
  options: { readonly comments?: "strip" | "keep" } = {}): SourceHit[] {
  const matcher = new RegExp(pattern.source, pattern.flags.replace("g", ""));
  const hits: SourceHit[] = [];
  for (const path of paths) {
    const raw = readRepoFile(path);
    const scanned = options.comments === "keep" ? raw : stripComments(raw, commentSyntax(path));
    const rawLines = raw.split("\n");
    scanned.split("\n").forEach((line, index) => {
      if (matcher.test(line)) hits.push({ path, line: index + 1, text: rawLines[index]!.trim() });
    });
  }
  return hits;
}

/** `path:line: text` lines, the form guard assertions compare against an empty list. */
export const formatHits = (hits: readonly SourceHit[]): string[] => hits.map(hit => `${hit.path}:${hit.line}: ${hit.text}`);
