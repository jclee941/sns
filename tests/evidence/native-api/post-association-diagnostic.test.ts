import { expect, onTestFinished, spyOn, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { account, harness, media, now, user } from "./read-fixture";

const root = () => media("987654321", user("876543210", "private_fixture_actor"));
const permalink = `https://www.threads.com/@private_fixture_actor/post/${root().code}`;
const path = new URL(permalink).pathname;
const blocked = { status: "blocked", reason: "missing_data", detail: "native_read_post_association" } as const;
const base = { event: "native_read_post_association_diagnostic", mode: "post", branch: "missing_root",
  rawCandidates: "one", parsedCandidates: "none", matchingRoots: "none", scope: "target" } as const;
const identifier = { predicate: "identifier", field: "fbid", presence: "absent", category: "undefined",
  root: 0, unavailable: false, repost: false } as const;
const capture = () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  return log;
};
type Case = {
  readonly label: string;
  readonly change: (post: ReturnType<typeof media>) => void;
  readonly failure: Readonly<Record<string, string | boolean | number>>;
};
const cases: readonly Case[] = [
  { label: "first missing identifier", change: p => {
    Reflect.deleteProperty(p, "fbid"); Object.assign(p, { pk: "PRIVATE_PK", has_liked: "PRIVATE_BOOL" });
  }, failure: identifier },
  { label: "required quote key precedes unavailable", change: p => {
    Reflect.deleteProperty(p.text_post_app_info.share_info, "quoted_post");
    Object.assign(p.text_post_app_info, { is_post_unavailable: true, can_reply: "PRIVATE_BOOL" });
  }, failure: { predicate: "required_key", field: "share_info.quoted_post", presence: "absent",
    category: "undefined", root: 0, unavailable: true, repost: false } },
  { label: "repost precedes unavailable", change: p => {
    Object.assign(p.text_post_app_info.share_info, { reposted_post: { private: "PRIVATE_REPOST" } });
    Object.assign(p.text_post_app_info, { is_post_unavailable: true });
  }, failure: { predicate: "repost", field: "share_info.reposted_post", presence: "present",
    category: "object", root: 0, unavailable: true, repost: true } },
  { label: "explicit unavailable", change: p => {
    Object.assign(p.text_post_app_info, { is_post_unavailable: true });
  }, failure: { predicate: "unavailable", field: "text_post_app_info.is_post_unavailable", presence: "present",
    category: "boolean", root: 0, unavailable: true, repost: false } },
  { label: "invalid body", change: p => { Object.assign(p, { caption: { text: { private: "PRIVATE_BODY" } } }); },
    failure: { predicate: "body", field: "caption", presence: "present", category: "object",
      root: 0, unavailable: false, repost: false } },
  { label: "shortcode mismatch", change: p => { p.pk = "765432109"; },
    failure: { predicate: "shortcode", field: "code", presence: "present", category: "string",
      root: 0, unavailable: false, repost: false } },
];

test.each(cases)("$label reports only the actual first finite target parse failure", async c => {
  const log = capture(), bad = root();
  bad.caption = { text: "PRIVATE_BODY_TOKEN_CURSOR_URL" };
  c.change(bad);
  const h = harness({ scripts: [bad] }), reader = createNativeApiReader(h.context);

  expect(await reader.post(permalink)).toEqual(blocked);
  expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([{ ...base, firstParseFailure: c.failure }]);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(
    /PRIVATE|private_fixture_actor|987654321|876543210|765432109|threads\.com|outer|inner/);
  expect(h.navigations).toEqual([path]);
  expect(h.executions).toEqual([]);
  expect(h.loaded).toEqual([]);
  expect(h.waits).toEqual([]);
  expect(h.context.uncertain.size).toBe(0);
  expect(await reader.port.identity()).toEqual({ status: "ok", value: account.username });
  expect(h.navigations).toEqual([path, "/@owner"]);
});

test.each([
  { label: "no raw target", scripts: [media("65")], diagnostic: {
    ...base, rawCandidates: "none", parsedCandidates: "none" } },
  { label: "valid raw code with an unassociated permalink", scripts: [media("987654321", user("300", "other"))],
    diagnostic: { ...base, parsedCandidates: "one" } },
  { label: "many valid unassociated candidates", scripts: [
    media("987654321", user("300", "other")), media("987654321", user("301", "another"))],
    diagnostic: { ...base, rawCandidates: "many", parsedCandidates: "many" } },
  { label: "conflicting normalized parsed roots", scripts: [
    root(), { ...root(), caption: { text: "PRIVATE_CONFLICT" } }],
    diagnostic: { ...base, branch: "conflicting_roots", rawCandidates: "many",
      parsedCandidates: "many", matchingRoots: "many" } },
])("$label preserves the same host rejection with finite association buckets", async c => {
  const log = capture(), h = harness({ scripts: c.scripts });

  expect(await createNativeApiReader(h.context).post(permalink)).toEqual(blocked);
  expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([c.diagnostic]);
  expect(h.navigations).toEqual([path]);
  expect(h.executions).toEqual([]);
  expect(h.waits).toEqual([]);
  expect(h.context.uncertain.size).toBe(0);
});

test("root ordinal saturates and unrelated malformed records cannot supply the predicate", async () => {
  const log = capture(), bad = root();
  Reflect.deleteProperty(bad, "fbid");
  const h = harness({ scripts: [...Array.from({ length: 257 }, () => ({ pk: "777" })), bad,
    { ...root(), pk: "PRIVATE_LATER_BAD_PK" }] });

  expect(await createNativeApiReader(h.context).post(permalink)).toEqual(blocked);
  expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([{
    ...base, rawCandidates: "many", firstParseFailure: { ...identifier, root: 255 },
  }]);
});

test.each(["unassociated", "different_predicate", "absent"] as const)(
  "final SSR scan replaces earlier malformed capture with %s", async kind => {
    const log = capture(), early = root(), final = root();
    Reflect.deleteProperty(early, "fbid");
    Object.assign(final, { caption: { text: { private: "PRIVATE_FINAL" } } });
    let scans = 0;
    const h = harness({ scripts: [{ toJSON: () => ++scans === 1 ? early :
      kind === "unassociated" ? media("987654321", user("300", "other")) :
      kind === "absent" ? media("65") : final }] });

    expect(await createNativeApiReader(h.context).post(permalink)).toEqual(blocked);
    expect(scans).toBe(2);
    expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([kind === "different_predicate"
      ? { ...base, firstParseFailure: { predicate: "body", field: "caption", presence: "present",
        category: "object", root: 0, unavailable: false, repost: false } }
      : { ...base, rawCandidates: kind === "absent" ? "none" : "one",
        parsedCandidates: kind === "absent" ? "none" : "one" }]);
    expect(h.navigations).toEqual([path]);
    expect(h.executions).toEqual([]);
  },
);

test("a later target rejection cannot inherit a prior read's parse failure", async () => {
  const log = capture(), bad = root();
  Reflect.deleteProperty(bad, "fbid");
  const scripts = [bad], h = harness({ scripts }), reader = createNativeApiReader(h.context);

  expect(await reader.post(permalink)).toEqual(blocked);
  scripts.splice(0, 1, media("65"));
  expect(await reader.post(permalink)).toEqual(blocked);
  expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([
    { ...base, firstParseFailure: identifier }, { ...base, rawCandidates: "none" },
  ]);
  expect(h.navigations).toEqual([path, path]);
  expect(h.executions).toEqual([]);
});

test("valid root discards a malformed duplicate without emitting diagnostics", async () => {
  const log = capture(), bad = root();
  Reflect.deleteProperty(bad, "fbid");
  const h = harness({ scripts: [bad, root()] });

  expect(await createNativeApiReader(h.context).post(permalink)).toMatchObject({
    status: "ok", value: { mediaId: root().pk, candidate: { text: "hello", permalink } },
  });
  expect(log.mock.calls).toEqual([]);
  expect(h.executions).toEqual([]);
});

test.each([
  { label: "viewer", options: { viewer: { id: "999", username: "owner" } }, detail: "native_read_viewer",
    reason: "identity_mismatch" },
  { label: "SSR viewer", options: { scripts: [
    ["BarcelonaSharedData", null, { viewer: { id: "999", username: "owner" } }]] },
    detail: "native_read_ssr_viewer", reason: "identity_mismatch" },
  { label: "route", options: { redirects: { [path]: "/challenge", "/@owner": "/challenge" } }, detail: "native_read_navigation",
    reason: "missing_data" },
] as const)("$label still stops the instance before any association event", async c => {
  const log = capture(), h = harness(c.options), reader = createNativeApiReader(h.context);
  const expected = { status: "blocked", reason: c.reason, detail: c.detail } as const;

  expect(await reader.post(permalink)).toEqual(expected);
  expect(await reader.port.identity()).toEqual(expected);
  expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual(c.detail === "native_read_navigation" ? [
    { event: "native_read_navigation_diagnostic", mode: "identity", readKind: "own_identity", stage: "readiness",
      expectedRoute: "profile", observedRoute: "challenge", documentChanged: false, navigationRetried: true, freshIdentity: "not_attempted" },
    { event: "native_read_navigation_diagnostic", mode: "post", readKind: "target_post", stage: "readiness",
      expectedRoute: "post", observedRoute: "challenge", documentChanged: false, navigationRetried: true, freshIdentity: "navigation" },
  ] : []);
  // A lost navigation is retried once; the failed fresh own-identity read keeps the stop global.
  expect(h.navigations).toEqual(c.detail === "native_read_navigation" ? [path, path, "/@owner", "/@owner"] : [path]);
  expect(h.executions).toEqual([]);
  expect(h.context.uncertain.size).toBe(0);
});

test("rate stop stays cached and never manufactures an association diagnostic", async () => {
  const log = capture(), h = harness({ scripts: [root()], payloads: {
    BarcelonaFriendshipsFollowersTabQuery: [{ errors: [{ code: 429, retry_after: 7, message: "PRIVATE_RATE" }] }],
  } }), reader = createNativeApiReader(h.context);
  const expected = { status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait", retryAt: now + 7000 } as const;

  expect(await reader.port.followers(2)).toEqual(expected);
  expect(await reader.post(permalink)).toEqual(expected);
  expect(log.mock.calls).toEqual([[JSON.stringify({ event: "native_read_provider_wait_diagnostic", mode: "followers",
    ownerPath: true, deadline: true })]]);
  expect(h.navigations).toEqual(["/@owner"]);
  expect(h.executions.map(e => e.name)).toEqual(["BarcelonaFriendshipsFollowersTabQuery"]);
  expect(h.waits).toEqual([now + 7000]);
  expect(h.context.uncertain.size).toBe(0);
});
