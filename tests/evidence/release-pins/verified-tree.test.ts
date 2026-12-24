import { expect, test } from "bun:test";
import { pinOnlyDiff, reuseDecision } from "../../../scripts/release/verified-tree.mjs";

const sha = "a".repeat(40), head = "b".repeat(40);
const facts = {
  sha, mergeTree: "tree1", headTree: "tree1", treeDiff: undefined as string | undefined, files: ["src/content/deal-algumon.ts"],
  pulls: [{ number: 146, merged_at: "2026-11-21T01:55:00Z", merge_commit_sha: sha, head: { sha: head } }],
  checkRuns: [{ name: "verify", head_sha: head, conclusion: "success" }],
};

test("a merged PR whose head tree equals the merge tree and passed verify is reused", () => {
  expect(reuseDecision(facts)).toEqual({ reuse: true, reason: "pull_request_146" });
});

test.each([
  ["no merged PR for the commit", { pulls: [{ ...facts.pulls[0]!, merge_commit_sha: head }] }, "no_merged_pull_request"],
  ["main moved between verify and merge", { mergeTree: "tree2" }, "tree_differs"],
  ["missing tree facts", { headTree: undefined }, "tree_differs"],
  ["unknown file listing", { files: null }, "files_unknown"],
  ["documentation-only PR whose suites CI skipped", { files: ["docs/coupang-deals.md", "src/content/AGENTS.md"] }, "pull_request_suites_skipped"],
  ["failed verify", { checkRuns: [{ name: "verify", head_sha: head, conclusion: "failure" }] }, "verify_not_successful"],
  ["verify of another commit", { checkRuns: [{ name: "verify", head_sha: sha, conclusion: "success" }] }, "verify_not_successful"],
  ["another check only", { checkRuns: [{ name: "pr-review", head_sha: head, conclusion: "success" }] }, "verify_not_successful"],
] as const)("%s keeps the full verification", (_name, change, reason) => {
  expect(reuseDecision({ ...facts, ...change })).toEqual({ reuse: false, reason });
});

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const pinDiff = (lines: readonly string[], path = "deploy/k3s/kustomization.yaml") => [
  `diff --git a/${path} b/${path}`, "index 96e6a16..d61b12f 100644", `--- a/${path}`, `+++ b/${path}`,
  "@@ -25 +25 @@ images:", ...lines, ""].join("\n");
const releasePin = pinDiff([`-    digest: ${digest("1")}`, `+    digest: ${digest("2")}`]);

test("a merge that differs from the verified head only by a release pin commit is reused", () => {
  expect(reuseDecision({ ...facts, mergeTree: "tree2", treeDiff: releasePin })).toEqual({ reuse: true, reason: "pull_request_146" });
});

test.each([
  ["no diff read", undefined],
  ["empty diff", ""],
  ["a pin file line other than a digest", pinDiff(["-    newTag: old", "+    newTag: new"])],
  ["a malformed digest", pinDiff([`+    digest: sha256:${"2".repeat(63)}`])],
  ["a digest change in another file", pinDiff([`-    digest: ${digest("1")}`, `+    digest: ${digest("2")}`], "deploy/k3s/runner.yaml")],
  ["a pin plus another PR's source", releasePin + pinDiff(["-old", "+new"], "src/content/deal-algumon.ts")],
] as const)("%s is not a pin-only difference", (_name, treeDiff) => {
  expect(pinOnlyDiff(treeDiff)).toBe(false);
  expect(reuseDecision({ ...facts, mergeTree: "tree2", treeDiff })).toEqual({ reuse: false, reason: "tree_differs" });
});
