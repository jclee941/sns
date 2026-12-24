import { expect, test } from "bun:test";
import { AUTOFIX_MARKER, autofixFingerprintMarker, autofixFingerprintRef, autofixSkipReason, listAutofixIssues,
  runAutofix, validateFixDiff } from "../../../src/runtime/error-issues-autofix";
import { issueBody, publicFinding } from "../../../src/runtime/error-issues";
import type { GithubIssue, GithubPort } from "../../../src/runtime/error-issues";
import { fakeGithub, START } from "./fixture";

function fixture() {
  const gh = fakeGithub(), finding = publicFinding({ kind: "stale_outcome", id: "private", detail: "comments: stale since a private time" });
  const issue: GithubIssue = { number: 12, state: "open", title: "[auto-error]", body: issueBody(finding, START, 1),
    created_at: new Date(START).toISOString(), closed_at: null, labels: [{ name: "auto-error" }], user: { login: "health-bot" } };
  gh.state.issues.push(issue);
  const calls: string[] = [];
  const ports = { github: gh.port, writer: gh.port, author: "health-bot",
    propose: async () => { calls.push("model"); return "patch"; },
    verify: async () => { calls.push("verify"); },
    publish: async () => { calls.push("publish"); return 44; } };
  return { ...gh, issue, calls, ports };
}
test("skip rules require managed label, valid fingerprint, open state and the configured issue author", () => {
  const f = fixture();
  expect(autofixSkipReason(f.issue, [], [], [], "health-bot")).toBeNull();
  for (const issue of [{ ...f.issue, state: "closed" as const }, { ...f.issue, body: "untrusted prose" },
    { ...f.issue, labels: [] }, { ...f.issue, user: { login: "other" } }, { ...f.issue, pull_request: {} }])
    expect(autofixSkipReason(issue, [], [], [], "health-bot")).toBe("not_managed_issue");
});
test("branch and open PR references skip exact issue only, including URL references", () => {
  const f = fixture();
  expect(autofixSkipReason(f.issue, [], [{ ref: "refs/heads/autofix/issue-12" }], [], "health-bot")).toBe("branch_exists");
  expect(autofixSkipReason(f.issue, [], [{ ref: "refs/heads/autofix/issue-123" }], [], "health-bot")).toBeNull();
  for (const body of ["Fixes #12.", "https://github.com/jclee941/sns/issues/12"])
    expect(autofixSkipReason(f.issue, [], [], [{ number: 3, title: "repair", body, head: { ref: "other" } }], "health-bot")).toBe("pull_exists");
  expect(autofixSkipReason(f.issue, [], [], [{ number: 3, title: "Fix #123", body: "", head: { ref: "other" } }], "health-bot")).toBeNull();
});
test("failure labels and reserved comments stop retries even after branch deletion", () => {
  const f = fixture();
  for (const name of ["autofix-failed", "autofix-attempted"])
    expect(autofixSkipReason({ ...f.issue, labels: [...f.issue.labels, { name }] }, [], [], [], "health-bot")).toBe("already_attempted");
  expect(autofixSkipReason(f.issue, [{ id: 1, body: AUTOFIX_MARKER, created_at: "" }], [], [], "health-bot")).toBe("already_attempted");
});
test("green attempt reserves before model, publishes once, and edits its one comment", async () => {
  const f = fixture();
  const status = await runAutofix(12, { ...f.ports, propose: async () => {
    expect(f.state.comments.get(12)?.[0]?.body).toContain(AUTOFIX_MARKER);
    f.calls.push("model"); return "patch";
  } });
  expect(status).toBe("pull_opened"); expect(f.calls).toEqual(["model", "verify", "publish"]);
  expect(f.state.comments.get(12)).toHaveLength(1); expect(f.state.comments.get(12)?.[0]?.body).toContain("#44");
  expect(await runAutofix(12, f.ports)).toBe("already_attempted");
  expect(f.calls).toHaveLength(3);
  expect(f.state.calls.some(c => c.path.includes("merge"))).toBe(false);
});
test.each(["model", "verify", "publish"] as const)("%s failure leaves one failure comment and permanently excludes retry", async stage => {
  const f = fixture();
  const ports = { ...f.ports,
    ...(stage === "model" ? { propose: async () => { throw new Error("provider-secret"); } } :
      stage === "verify" ? { verify: async () => { throw new Error("secret assertion output"); } } :
        { publish: async () => { throw new Error("token in network error"); } }) };
  expect(await runAutofix(12, ports)).toBe("failed");
  expect(f.state.comments.get(12)).toHaveLength(1);
  expect(f.state.comments.get(12)?.[0]?.body).not.toContain("secret");
  expect(f.issue.labels.some(l => l.name === "autofix-failed")).toBe(true);
  const before = [...f.calls];
  expect(await runAutofix(12, f.ports)).toBe("already_attempted");
  expect(f.calls).toEqual(before);
  if (stage !== "publish") expect(f.calls).not.toContain("publish");
});
test("a closed or edited issue during verification never publishes", async () => {
  const f = fixture();
  expect(await runAutofix(12, { ...f.ports, verify: async () => { f.issue.state = "closed"; } })).toBe("failed");
  expect(f.calls).not.toContain("publish");
});
test.each(["", "NO_DIFF"])("no diff stops before verification and names the reason", async answer => {
  const f = fixture();
  expect(await runAutofix(12, { ...f.ports, propose: async () => answer })).toBe("failed");
  expect(f.calls).toHaveLength(0);
  expect(f.state.comments.get(12)?.[0]?.body).toContain("no_diff");
  expect(f.issue.labels.some(l => l.name === "autofix-failed")).toBe(true);
});
test("all PR pages are inspected before model execution", async () => {
  const f = fixture();
  f.state.pulls = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: "unrelated", body: "", head: { ref: `other-${i}` } }));
  f.state.pulls.push({ number: 101, title: "Fix #12", body: "", head: { ref: "manual-fix" } });
  expect(await runAutofix(12, f.ports)).toBe("pull_exists");
  expect(f.calls).toEqual([]); expect(f.state.comments.get(12)).toBeUndefined();
  expect(f.state.calls.some(c => c.path.startsWith("/pulls?state=all"))).toBe(true);
});
test("closed or merged PR history prevents a second PR for a recreated same-fingerprint issue", async () => {
  const f = fixture();
  f.state.issues.push({ ...f.issue, number: 7, state: "closed", closed_at: new Date(START - 30 * 86_400_000).toISOString() });
  // The API state=all response includes this old PR even though its branch has been deleted.
  f.state.pulls.push({ number: 30, state: "closed", title: "Previous repair", body: "Fixes #7", head: { ref: "deleted-manual-branch" } });
  expect(await runAutofix(12, f.ports)).toBe("pull_exists");
  expect(f.calls).toHaveLength(0);
});
test("a fingerprint PR marker blocks a second PR even without the previous issue or branch in inventory", async () => {
  const f = fixture(), fingerprint = /sns-auto-error:v1:([a-f0-9]{64})/.exec(f.issue.body!)![1]!;
  f.state.pulls.push({ number: 30, state: "closed", title: "Previous repair", body: autofixFingerprintMarker(fingerprint), head: { ref: "old-branch" } });
  expect(await runAutofix(12, f.ports)).toBe("pull_exists");
  expect(f.calls).toHaveLength(0);
});
test("atomic fingerprint reservation allows at most one PR across simultaneous different issue numbers", async () => {
  const f = fixture();
  f.state.issues.push({ ...f.issue, number: 13 });
  let release = () => {}, arrived = 0;
  const bothReserved = new Promise<void>(resolve => { release = resolve; });
  const writer: GithubPort = { async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
    if (method === "POST" && path === "/git/refs") {
      if (++arrived === 2) release();
      await bothReserved;
    }
    return f.port.request<T>(method, path, payload);
  } };
  const results = await Promise.all([runAutofix(12, { ...f.ports, writer }), runAutofix(13, { ...f.ports, writer })]);
  expect(results.filter(status => status === "pull_opened")).toHaveLength(1);
  expect(f.calls.filter(call => call === "publish")).toHaveLength(1);
  expect(f.calls.filter(call => call === "model")).toHaveLength(1);
  expect(f.state.refs.filter(ref => ref.ref.startsWith("refs/heads/autofix/fingerprint-"))).toHaveLength(1);
});
test("a permanent fingerprint reservation survives issue reopening and head branch deletion", async () => {
  const f = fixture(), fingerprint = /sns-auto-error:v1:([a-f0-9]{64})/.exec(f.issue.body!)![1]!;
  f.state.refs.push({ ref: autofixFingerprintRef(fingerprint) });
  expect(await runAutofix(12, f.ports)).toBe("fingerprint_reserved");
  expect(f.calls).toHaveLength(0);
});
test("scheduled discovery finds unattempted issues and never redispatches reserved fingerprints", async () => {
  const f = fixture();
  f.state.issues.push({ ...f.issue, number: 13, labels: [...f.issue.labels, { name: "autofix-attempted" }] });
  expect(await listAutofixIssues(f.port, "health-bot")).toEqual([12]);
  await runAutofix(12, f.ports);
  expect(await listAutofixIssues(f.port, "health-bot")).toEqual([]);
});
test("lost reservation response cannot trigger another model call or comment", async () => {
  const f = fixture();
  const lost: GithubPort = { async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
    const value = await f.port.request<T>(method, path, payload);
    if (method === "POST" && path === "/issues/12/comments") throw new Error("response lost");
    return value;
  } };
  expect(await runAutofix(12, { ...f.ports, github: lost })).toBe("failed");
  expect(await runAutofix(12, f.ports)).toBe("already_attempted");
  expect(f.calls).toHaveLength(0); expect(f.state.comments.get(12)).toHaveLength(1);
});
test("inspection failure reports once without model or publication", async () => {
  const f = fixture();
  const broken: GithubPort = { async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
    if (path.startsWith("/git/")) throw new Error("secret transport detail");
    return f.port.request<T>(method, path, payload);
  } };
  expect(await runAutofix(12, { ...f.ports, github: broken })).toBe("failed");
  expect(await runAutofix(12, f.ports)).toBe("already_attempted");
  expect(f.state.comments.get(12)).toHaveLength(1); expect(f.calls).toHaveLength(0);
});
const valid = "diff --git a/src/runtime/health.ts b/src/runtime/health.ts\n--- a/src/runtime/health.ts\n+++ b/src/runtime/health.ts\n@@ -1 +1 @@\n-old\n+new\n";
test("valid bounded unified diff accepts only supplied source and new regression tests", () => {
  const result = validateFixDiff(`\`\`\`diff\n${valid}\`\`\``, new Set(["src/runtime/health.ts"]), 12);
  expect(result.paths).toEqual(["src/runtime/health.ts"]);
  expect(result.diff).toBe(valid);
});
test.each([
  "NO_DIFF",
  valid.replaceAll("src/runtime/health.ts", ".github/workflows/release.yml"),
  valid.replaceAll("src/runtime/health.ts", "tests/evidence/health-watchdog/health.test.ts"),
  valid.replaceAll("src/runtime/health.ts", "src/runtime/../health.ts"),
  valid.replace("+++ b/src/runtime/health.ts", "+++ b/src/secret.ts"),
  valid.replace("@@ -1 +1 @@", "new mode 120000\n@@ -1 +1 @@"),
  valid.replace("+new", "+// @ts-ignore"),
  valid.replace("+new", "+test.skip('bug', () => {})"),
  valid + "diff --git \"a/quoted\" \"b/quoted\"\n",
])("rejects unsafe, unsupported or empty model diff %#", diff => {
  expect(() => validateFixDiff(diff, new Set(["src/runtime/health.ts"]), 12)).toThrow();
});
