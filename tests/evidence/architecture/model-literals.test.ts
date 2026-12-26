import { expect, test } from "bun:test";
import { MODEL_IDS } from "../../../src/config/models";
import { commentSyntax, readRepoFile, repoFiles, stripComments } from "../shared/source-scan";

// Explicit transpiler flags: never inline constants into literals and never swallow syntax errors.
const TRANSPILER_OPTIONS = {
  target: "bun",
  inline: false,
  deadCodeElimination: false,
  minifyWhitespace: false,
  trimUnusedImports: false,
  treeShaking: false,
} as const;
const tsTranspiler = new Bun.Transpiler({ loader: "ts", ...TRANSPILER_OPTIONS });
const jsTranspiler = new Bun.Transpiler({ loader: "js", ...TRANSPILER_OPTIONS });

const R1_MODEL_ID = /(?<![A-Za-z0-9_.-])(?:gemini|ais|gpt|flow|claude|grok|exaone|k-exaone|imagen|veo)[-_][a-z0-9*][A-Za-z0-9._:*-]*/gu;
const R2_ENV_LITERAL_DEFAULT = /(?:SNS_[A-Z0-9_]*MODEL[A-Z0-9_]*|REVIEW_MODEL)\b["'\]]*\s*(?:\|\||\?\?)\s*(["'`])(?!\1)/gu;
const R3_PINNED_ENV = /^\s*-?\s*(?:ENV\s+|export\s+|Environment=)?["']?(?:SNS_[A-Z0-9_]*MODEL[A-Z0-9_]*|REVIEW_MODEL)\s*[:=\s]\s*[^\s#]/gmu;
const R4_BASE_URL = /(?<![A-Za-z0-9-])(?:cliproxy|gateway)\.[a-z0-9.-]+/gu;
const R5_MODEL_NOT_FOUND = /model_not_found|unknown provider/gu;
const R5_INVALID_MODEL_NAME = /invalid model name/giu;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const CURRENT_IDS_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_.-])(?:${Object.values(MODEL_IDS).map(escapeRegExp).join("|")})(?![A-Za-z0-9_-]|\\.[0-9])`,
  "gu",
);

// Exact allowlists with one-line ownership reasons:
// - src/config/models.ts: sole source of truth for canonical model IDs (R1).
// - src/config/served-models.ts: sole CPA base URL & model-unavailable classifier owner (R4, R5).
const ALLOWLIST_R1 = new Set(["src/config/models.ts"]);
const ALLOWLIST_R4 = new Set(["src/config/served-models.ts"]);
const ALLOWLIST_R5 = new Set(["src/config/served-models.ts"]);

// - architecture/model-registry.test.ts & model-literals.test.ts: registry pin lists & guard definitions (Scope B).
const ALLOWLIST_SCOPE_B = new Set([
  "tests/evidence/architecture/model-registry.test.ts",
  "tests/evidence/architecture/model-literals.test.ts",
]);

const ROOT_MODELS_HEADING = "- **Models (no flash, no Claude, no sol):**";

function transformSource(path: string, raw: string): { readonly text: string; readonly isJsLike: boolean } {
  if (/\.(?:[cm]?ts|tsx)$/u.test(path)) {
    return { text: tsTranspiler.transformSync(raw), isJsLike: true };
  }
  if (/\.(?:[cm]?js|jsx)$/u.test(path)) {
    return { text: jsTranspiler.transformSync(raw), isJsLike: true };
  }
  const syntax = commentSyntax(path);
  if (syntax !== "none") return { text: stripComments(raw, syntax), isJsLike: false };
  // Systemd units, Python scripts, and container configs support # (and ; in INI-like units).
  if (/\.(?:py|service|timer|conf|dockerignore)$/u.test(path)) {
    const hashStripped = stripComments(raw, "hash");
    if (/\.(?:service|timer|conf)$/u.test(path)) {
      return {
        text: hashStripped.split("\n").map(line => /^\s*;/u.test(line) ? "" : line).join("\n"),
        isJsLike: false,
      };
    }
    return { text: hashStripped, isJsLike: false };
  }
  return { text: raw, isJsLike: false };
}

function collectMatches(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(new RegExp(pattern.source, pattern.flags))].map(m => m[0]);
}

test("Scope A positive controls: every rule matches synthetic violations and transpiler drops types/comments and fails on invalid syntax", () => {
  expect(collectMatches('const m = "gemini-0-synthetic"; const a = "ais-4-synthetic"; const img = "gpt-image-1";', R1_MODEL_ID))
    .toEqual(["gemini-0-synthetic", "ais-4-synthetic", "gpt-image-1"]);
  expect(collectMatches('env.SNS_POST_LLM_MODEL || "synthetic"; env["REVIEW_MODEL"] ?? `x`; env.SNS_LLM_MODEL ?? ""', R2_ENV_LITERAL_DEFAULT))
    .toEqual(['SNS_POST_LLM_MODEL || "', 'REVIEW_MODEL"] ?? `']);
  expect(collectMatches([
    "REVIEW_MODEL: synthetic",
    "ENV SNS_CARD_LLM_MODEL=synthetic",
    "export SNS_LLM_MODEL=synthetic",
    'Environment="SNS_POST_LLM_MODEL=synthetic"',
    "# REVIEW_MODEL: commented",
  ].join("\n"), R3_PINNED_ENV)).toHaveLength(4);
  expect(collectMatches('const url = "https://cliproxy.example/v1"; const gw = "https://gateway.example/v1";', R4_BASE_URL))
    .toEqual(["cliproxy.example", "gateway.example"]);
  expect(collectMatches('const coupang = "https://api-gateway.coupang.com";', R4_BASE_URL)).toEqual([]);
  expect(collectMatches('if (/unknown provider|model_not_found/iu.test(msg)) {}', R5_MODEL_NOT_FOUND))
    .toEqual(["unknown provider", "model_not_found"]);
  expect(collectMatches('const codes = new Set(["MODEL_NOT_FOUND"]);', R5_MODEL_NOT_FOUND)).toEqual([]);
  expect(collectMatches('if (/Invalid model name/iu.test(msg)) {}', R5_INVALID_MODEL_NAME))
    .toEqual(["Invalid model name"]);

  // Transpiler strips type-only literals and comments while preserving runtime literals.
  const stripped = tsTranspiler.transformSync(
    'type Old = "gemini-0-type"; // gemini-0-comment\nexport const LIVE = "gemini-0-runtime";',
  );
  expect(collectMatches(stripped, R1_MODEL_ID)).toEqual(["gemini-0-runtime"]);
  // Broken syntax must hard-fail rather than being skipped.
  expect(() => tsTranspiler.transformSync("export const broken = ;")).toThrow();
});

test("Scope A: no un-allowlisted model literals, env defaults, pins, base URLs, or unavailable classifiers in src/scripts/deploy/docker/.github/evals", () => {
  const files = repoFiles(
    "src/**/*",
    "scripts/**/*.{mjs,js,ts,sh}",
    "scripts/**/*Dockerfile*",
    "deploy/**/*.{ts,mjs,sh,yaml,yml,service,timer}",
    "docker/**/*.mjs",
    "docker/**/*.sh",
    "docker/**/*Dockerfile*",
    ".github/**/*.{yml,yaml}",
    "evals/**/*",
  ).filter(path =>
    !path.endsWith(".md") &&
    !path.startsWith("evals/promptfoo/results/") &&
    !/\.(?:png|jpe?g|webp|gif|ico|ttf|otf|woff2?|wasm|gz|zst|zip)$/iu.test(path),
  );

  expect(files.length).toBeGreaterThanOrEqual(320);
  expect(files).toContain("src/content/writer.ts");
  expect(files).toContain("scripts/ci/pr-review.mjs");
  expect(files).toContain("deploy/k3s/web-tunnel.ts");
  expect(files).toContain("deploy/operator/export-web-session.ts");
  expect(files).toContain("evals/promptfoo/providers/local_cli.py");

  const r1Hits: string[] = [];
  const r2Hits: string[] = [];
  const r3Hits: string[] = [];
  const r4Hits: string[] = [];
  const r5Hits: string[] = [];

  for (const path of files) {
    const raw = readRepoFile(path);
    const { text, isJsLike } = transformSource(path, raw);
    if (!ALLOWLIST_R1.has(path)) {
      const m = collectMatches(text, R1_MODEL_ID);
      if (m.length) r1Hits.push(`${path}: ${m.join(", ")}`);
    }
    const m2 = collectMatches(text, R2_ENV_LITERAL_DEFAULT);
    if (m2.length) r2Hits.push(`${path}: ${m2.join(", ")}`);
    if (!isJsLike) {
      const m3 = collectMatches(text, R3_PINNED_ENV);
      if (m3.length) r3Hits.push(`${path}: ${m3.join(", ")}`);
    }
    if (!ALLOWLIST_R4.has(path)) {
      const m4 = collectMatches(text, R4_BASE_URL);
      if (m4.length) r4Hits.push(`${path}: ${m4.join(", ")}`);
    }
    if (!ALLOWLIST_R5.has(path)) {
      const m5 = [...collectMatches(text, R5_MODEL_NOT_FOUND), ...collectMatches(text, R5_INVALID_MODEL_NAME)];
      if (m5.length) r5Hits.push(`${path}: ${m5.join(", ")}`);
    }
  }

  expect(r1Hits).toEqual([]);
  expect(r2Hits).toEqual([]);
  expect(r3Hits).toEqual([]);
  expect(r4Hits).toEqual([]);
  expect(r5Hits).toEqual([]);
}, 30_000);

test("Scope B: tests reference constants or synthetic IDs and never hardcode current MODEL_IDS values", () => {
  const sampleId = MODEL_IDS.hydrogen;
  expect(collectMatches(`const m = ${JSON.stringify(sampleId)};`, CURRENT_IDS_PATTERN)).toEqual([sampleId]);
  expect(collectMatches('const old = "flow-nano-banana-pro"; const gpt = "gpt-image-2.5";', CURRENT_IDS_PATTERN)).toEqual([]);
  expect(collectMatches(`const longer = ${JSON.stringify(`${sampleId}-v2`)};`, CURRENT_IDS_PATTERN)).toEqual([]);

  const files = repoFiles("tests/**/*.ts", "tests/**/*.mjs");
  expect(files.length).toBeGreaterThanOrEqual(300);
  expect(files).toContain("tests/evidence/model-usage/attempt-retry.test.ts");

  const hits: string[] = [];
  for (const path of files) {
    const raw = readRepoFile(path);
    const { text } = transformSource(path, raw);
    if (ALLOWLIST_SCOPE_B.has(path)) continue;
    const matches = collectMatches(text, CURRENT_IDS_PATTERN);
    if (matches.length) hits.push(`${path}: ${matches.join(", ")}`);
  }
  expect(hits).toEqual([]);
}, 30_000);

test("Scope C: Markdown documentation names constants outside the single root AGENTS.md Models line", () => {
  const sampleId = MODEL_IDS.neon;
  expect(collectMatches(`default \`${sampleId}\` and https://cliproxy.example/v1`, CURRENT_IDS_PATTERN)).toEqual([sampleId]);
  expect(collectMatches("https://cliproxy.example/v1", R4_BASE_URL)).toEqual(["cliproxy.example"]);

  const files = repoFiles(
    "AGENTS.md",
    "{src,tests,docs,deploy,scripts,evals,native-acceptance,.github}/**/*.md",
  ).filter(path => !path.startsWith("evals/promptfoo/results/"));

  expect(files.length).toBeGreaterThanOrEqual(25);
  expect(files).toContain("AGENTS.md");
  expect(files).toContain("docs/card-news.md");

  const idHits: string[] = [];
  const urlHits: string[] = [];
  for (const path of files) {
    const lines = readRepoFile(path).split("\n");
    lines.forEach((line, index) => {
      const isRootModelsLine = path === "AGENTS.md" && line.startsWith(ROOT_MODELS_HEADING);
      if (!isRootModelsLine && CURRENT_IDS_PATTERN.test(line)) {
        CURRENT_IDS_PATTERN.lastIndex = 0;
        idHits.push(`${path}:${index + 1}: ${line.trim()}`);
      }
      if (R4_BASE_URL.test(line)) {
        R4_BASE_URL.lastIndex = 0;
        urlHits.push(`${path}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  expect(idHits).toEqual([]);
  expect(urlHits).toEqual([]);
}, 30_000);
