import { expect, test } from "bun:test";
import { findInFiles, formatHits, readRepoFile, repoFiles } from "../shared/source-scan";

const REQUIRED_AI_REVIEW_PATTERN = /\brequired?\b[^.;\n]*`?ai-review`?|\bai-review`?\s+(?:check\s+)?(?:is\s+)?required\b|\bfailing the required ai-review\b|\bAI review must run\b/iu;

test("docs and CI scripts never describe advisory ai-review as a required merge check", () => {
  expect("PRs require only `verify`; `ai-review` is advisory").not.toMatch(REQUIRED_AI_REVIEW_PATTERN);
  expect("PRs require `verify` and `ai-review`").toMatch(REQUIRED_AI_REVIEW_PATTERN);
  expect("`ai-review` check is required").toMatch(REQUIRED_AI_REVIEW_PATTERN);
  expect("CI and AI review must run").toMatch(REQUIRED_AI_REVIEW_PATTERN);

  const files = repoFiles(
    "AGENTS.md",
    "{src,tests,docs,deploy,scripts,evals,native-acceptance,.github}/**/*.md",
    "scripts/ci/pr-review.mjs",
    ".github/workflows/*.yml",
    "src/runtime/error-issues-autofix-cli.ts",
  );
  const hits = findInFiles(files, REQUIRED_AI_REVIEW_PATTERN, { comments: "keep" });
  expect(
    formatHits(hits),
    "ai-review is advisory (merging requires only verify); remove required/must-run wording.",
  ).toEqual([]);
});

test("coupang-deals documentation matches the no-community-name card rule", () => {
  const doc = readRepoFile("docs/coupang-deals.md");
  expect(doc).not.toMatch(/where the deal surfaced/iu);
  const hits = findInFiles(["docs/coupang-deals.md"], /뽐뿌|루리웹|커뮤니티/u);
  const unexpected = hits.filter(hit => !/뽐뿌핫딜 ㄴㄴ|no card or caption names the community|stored `community` is evidence only/u.test(hit.text));
  expect(formatHits(unexpected)).toEqual([]);
  expect(hits.length).toBe(2);
});

test("docs-only CI fast path runs docs-consistency.test.ts alongside model guards", () => {
  const ci = readRepoFile(".github/workflows/ci.yml");
  expect(ci).toContain("./tests/evidence/architecture/docs-consistency.test.ts");
});
