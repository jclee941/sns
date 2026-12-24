import { expect, test } from "bun:test";
import { createApi } from "../../../src/engagement/api";
import { moduleGraph } from "../shared/import-graph";
import { findInFiles, formatHits, REPO_ROOT, repoFiles } from "../shared/source-scan";

test("src/config/ stays a pure leaf layer with zero upward imports", () => {
  const seeds = repoFiles("src/config/*.ts");
  const graph = moduleGraph(REPO_ROOT, seeds);
  const violations: string[] = [];
  for (const file of seeds) {
    for (const target of graph.combinedEdges.get(file) ?? []) {
      if (!target.startsWith("src/config/")) {
        violations.push(`${file} -> ${target}`);
      }
    }
  }
  expect(violations).toEqual([]);
});

test("leaf integrations (web-http, session, bootstrap, token-refresh-state) do not import src/engagement/", () => {
  const checked = [
    "src/integrations/threads-web-http.ts",
    "src/integrations/threads-session.ts",
    "src/integrations/threads-web-bootstrap.ts",
    "src/integrations/threads-token-refresh-state.ts",
  ];
  const graph = moduleGraph(REPO_ROOT, checked);
  const violations: string[] = [];
  for (const file of checked) {
    for (const target of graph.combinedEdges.get(file) ?? []) {
      if (target.startsWith("src/engagement/")) violations.push(`${file} -> ${target}`);
    }
  }
  expect(violations).toEqual([]);
});

test("src/ files import object and threadsId from src/config/record.ts instead of src/engagement/api.ts", () => {
  const files = repoFiles("src/**/*.ts").filter(file => file !== "src/engagement/api.ts");
  const hits = findInFiles(files, /import\s*\{[^}]*\b(?:object|threadsId)\b[^}]*\}\s*from\s*["']\.\.?\/(?:engagement\/)?api["']/u);
  expect(formatHits(hits)).toEqual([]);
});

test("createApi sends Bearer Authorization header instead of embedding access_token in GET URLs", async () => {
  const seen: { url: string; auth: string | null }[] = [];
  const api = createApi({
    token: "SYNTHETIC_BEARER_TOKEN",
    timeoutMs: 5_000,
    now: () => 1_700_000_000_000,
    fetch: async request => {
      seen.push({ url: request.url, auth: request.headers.get("authorization") });
      return Response.json({ id: "1" });
    },
  });
  const res = await api("GET", "me", { fields: "id" });
  expect(res).toEqual({ status: "ok", body: { id: "1" } });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.url).not.toContain("SYNTHETIC_BEARER_TOKEN");
  expect(seen[0]!.url).not.toContain("access_token=");
  expect(seen[0]!.auth).toBe("Bearer SYNTHETIC_BEARER_TOKEN");
});

test("src/, deploy/, scripts/, and tests/evidence/ files never hardcode personal workstation /home/jclee/ paths", () => {
  const files = repoFiles(
    "src/**/*.{ts,mts,js,mjs}",
    "deploy/**/*.{ts,mts,js,mjs,sh,service,timer,yaml,yml}",
    "scripts/**/*.{ts,mts,js,mjs,sh}",
    "scripts/**/*Dockerfile*",
    "tests/evidence/**/*.{ts,mts,js,mjs}",
  ).filter(file => file !== "tests/evidence/architecture/layer-boundaries.test.ts");
  const hits = findInFiles(files, /\/home\/jclee\b/u);
  expect(formatHits(hits)).toEqual([]);
});

test("src/review/review-receipts.ts stays pure without browser SDK or DOM adapter value imports", () => {
  const graph = moduleGraph(REPO_ROOT, ["src/review/review-receipts.ts"]);
  const targets = [...(graph.combinedEdges.get("src/review/review-receipts.ts") ?? [])];
  const forbidden = targets.filter(target =>
    /^src\/engagement\/(?:browser|photo-receipt)/u.test(target));
  expect(forbidden).toEqual([]);
});

test("src/content/ stays free of upward imports into src/growth/ and src/review/review-image.ts", () => {
  const seeds = repoFiles("src/content/*.ts");
  const graph = moduleGraph(REPO_ROOT, seeds);
  const violations: string[] = [];
  for (const file of seeds) {
    for (const target of graph.combinedEdges.get(file) ?? []) {
      if (target.startsWith("src/growth/") || target === "src/review/review-image.ts") {
        violations.push(`${file} -> ${target}`);
      }
    }
  }
  expect(violations).toEqual([]);
});

test("src/ modules import review target config from review-target-config.ts instead of CLI entrypoints", () => {
  const files = repoFiles("src/**/*.ts").filter(file =>
    file !== "src/review/review-cli.ts" && file !== "src/review/review-buttons-cli.ts");
  const hits = findInFiles(files, /from\s*["']\.\.?\/(?:review\/)?review-(?:buttons-)?cli["']/u);
  expect(formatHits(hits)).toEqual([]);
});

test("notify slack-format stays free of reporting-specific Block Kit layout", () => {
  const hits = findInFiles(["src/integrations/notify/slack-format.ts", "src/review/slack-format.ts"],
    /\b(?:buildPerformanceBlocks|formatHeadlineTrialParagraph|decorateActivityTopicSection|ACTIVITY_TOPIC_EMOJI)\b/u);
  expect(formatHits(hits)).toEqual([]);
});

test("src/integrations/notify/ stays a pure leaf layer and reporting/health avoid review notify wrappers", () => {
  const notifySeeds = repoFiles("src/integrations/notify/*.ts");
  const notifyGraph = moduleGraph(REPO_ROOT, notifySeeds);
  const notifyViolations: string[] = [];
  for (const file of notifySeeds) {
    for (const target of notifyGraph.combinedEdges.get(file) ?? []) {
      if (!target.startsWith("src/integrations/notify/") && !target.startsWith("src/config/")) {
        notifyViolations.push(`${file} -> ${target}`);
      }
    }
  }
  expect(notifyViolations).toEqual([]);

  const consumerSeeds = repoFiles("src/reporting/*.ts", "src/runtime/health*.ts");
  const consumerGraph = moduleGraph(REPO_ROOT, consumerSeeds);
  const consumerViolations: string[] = [];
  for (const file of consumerSeeds) {
    for (const target of consumerGraph.combinedEdges.get(file) ?? []) {
      if (/^src\/review\/(?:review-telegram|slack|slack-format|telegram-format)\.ts$/u.test(target)) {
        consumerViolations.push(`${file} -> ${target}`);
      }
    }
  }
  expect(consumerViolations).toEqual([]);
});

test("src/content/deal-card.ts reuses compositor.ts instead of duplicating Bun.WebView/Bun.serve", () => {
  const hits = findInFiles(["src/content/deal-card.ts"], /\b(?:Bun\.serve|new Bun\.WebView)\b/u);
  expect(formatHits(hits)).toEqual([]);
});

test("src/reporting/ stays free of imports into src/runtime/health*", () => {
  const seeds = repoFiles("src/reporting/*.ts");
  const graph = moduleGraph(REPO_ROOT, seeds);
  const violations: string[] = [];
  for (const file of seeds) {
    for (const target of graph.combinedEdges.get(file) ?? []) {
      if (/^src\/runtime\/health\b/u.test(target)) violations.push(`${file} -> ${target}`);
    }
  }
  expect(violations).toEqual([]);
});

test("post-images.ts and card-news-article.ts reuse safe-http.ts instead of duplicating BlockList/DNS/HTTPS fetchers", () => {
  const hits = findInFiles(["src/content/post-images.ts", "src/content/card-news-article.ts"],
    /\b(?:new BlockList|from "node:dns\/promises"|from "node:https")\b/u);
  expect(formatHits(hits)).toEqual([]);
});

test("card-news modules avoid module-global WeakMap vision state and observedFetch wrappers", () => {
  const files = repoFiles("src/content/card-news*.ts");
  const hits = findInFiles(files, /\b(?:visionRoutes|observedFetch)\b/u);
  expect(formatHits(hits)).toEqual([]);
});

test("src/storage/core-*.ts stays a leaf layer without domain imports or double SQLite verification", () => {
  const seeds = repoFiles("src/storage/core-*.ts");
  const graph = moduleGraph(REPO_ROOT, seeds);
  const violations: string[] = [];
  for (const file of seeds) {
    for (const target of graph.combinedEdges.get(file) ?? []) {
      if (!target.startsWith("src/storage/") && !target.startsWith("src/config/")) {
        violations.push(`${file} -> ${target}`);
      }
    }
  }
  expect(violations).toEqual([]);
  const doubleOpen = findInFiles(["src/storage/core-authority-selection.ts"], /\bresolveCoreAuthority\b/u);
  expect(formatHits(doubleOpen)).toEqual([]);
});
