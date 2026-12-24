import { expect, test } from "bun:test";
import { checkEngagementCapabilities, type ThreadsEngagement } from "../../../src/engagement/engagement";
import { executeReciprocity } from "../../../src/engagement/reciprocity";
import { runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { ACCOUNT, fixture, options, pending, post } from "./fixture";

function reposts(f: Awaited<ReturnType<typeof fixture>>): ThreadsEngagement {
  return {
    accountId: ACCOUNT,
    capabilities: checkEngagementCapabilities(["threads_basic", "threads_content_publish"]),
    findKeywordCandidates: async () => { throw new Error("Unexpected discovery"); },
    planRepost: async postId => ({ status: "planned", accountId: ACCOUNT, postId, used: 0, limit: 3 }),
    executeRepost: async postId => {
      f.calls.push("apiRepost");
      return { status: "reposted", accountId: ACCOUNT, postId, repostId: "123456" };
    },
  };
}

test.each(["legacy identity absent", "selected identity absent"] as const)(
  "mixed-transport execution excludes an unresolved actor alias when %s", async scenario => {
    const old = scenario === "legacy identity absent" ? pending : { ...pending, targetWebId: "9001" };
    const f = await fixture([old]);
    try {
      const target = { ...post("renamed", "9999"), source: "inbound" as const,
        ...(scenario === "selected identity absent" ? { webActorId: undefined } : {}) };
      const result = await executeReciprocity(target, {
        browser: f.browser, reposts: reposts(f), store: f.store(), now: f.now,
      });
      expect(f.calls).toEqual([]);
      expect(["unresolved", "blocked"]).toContain(result.status);
      expect((await f.store().read()).entries).toEqual([old]);
    } finally { await f.close(); }
  });

test("mixed-transport execution preserves pending history while a canonically independent actor completes", async () => {
  const f = await fixture();
  try {
    expect(await executeReciprocity({ ...post("bob", "8002"), source: "inbound" }, {
      browser: f.browser, reposts: reposts(f), store: f.store(), now: f.now,
    })).toMatchObject({ status: "recorded", entry: { targetUsername: "bob", status: "succeeded" } });
    expect(f.calls).toEqual(["follow:bob", "like:bob", "apiRepost"]);
    expect((await f.store().read()).entries[0]).toEqual(pending);
  } finally { await f.close(); }
});

test.each(["unscoped", "instance", "target"] as const)(
  "discovery continues after a failed read only with trusted target scope: %s", async scope => {
    const old = { ...pending, targetWebId: "9001" };
    const f = await fixture([old]);
    try {
      let discoveries = 0;
      f.browser.discover = async () => ++discoveries === 1 ? {
        status: "blocked", reason: "browser_error", detail: "native_api_operation_failed",
        ...(scope === "unscoped" ? {} : { nativeScope: scope }),
      } : { status: "ok", value: [post("bob", "8002")] };
      const result = await runInvitationFirst({ ...options, queries: ["first", "second"] }, f.ports());
      if (scope === "target") {
        expect(result.code).toBe(0);
        expect(f.calls).toEqual(["follow:bob", "like:bob", "repost:bob", "reply:bob"]);
      } else {
        expect(result).toMatchObject({ code: 1, value: { status: "blocked", reason: "browser_error" } });
        expect(discoveries).toBe(1);
        expect(f.calls).toEqual([]);
      }
      expect((await f.store().read()).entries[0]).toEqual(old);
    } finally { await f.close(); }
  });

test.each(["unscoped", "instance", "target"] as const)(
  "control admission skips a failed candidate only with trusted target scope: %s", async scope => {
    const f = await fixture([]);
    try {
      f.browser.discover = async () => ({ status: "ok", value: [post("bob", "8002"), post("carol", "8003")] });
      f.browser.plan = async candidate => candidate.username === "bob" ? {
        status: "blocked", reason: "missing_data", detail: "control_unavailable",
        ...(scope === "unscoped" ? {} : { nativeScope: scope }),
      } : { status: "ok", value: { follow: "ready", like: "ready" } };
      const result = await runInvitationFirst(options, f.ports());
      if (scope === "target") {
        expect(result.code).toBe(0);
        expect(f.calls).toEqual(["follow:carol", "like:carol", "repost:carol", "reply:carol"]);
      } else {
        expect(result).toMatchObject({ code: 1, value: { status: "blocked", outcome: { reason: "missing_data" } } });
        expect(f.calls).toEqual([]);
      }
    } finally { await f.close(); }
  });
