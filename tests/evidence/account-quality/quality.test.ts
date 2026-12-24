import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { accountQuality, assessAccountQuality, createQualityCache, parseQualityCache, QUALITY_TTL, rankQualityCandidates,
  type AccountQualityEvidence } from "../../../src/engagement/account-quality";
import type { BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import { readFailureScope, scopedReadFailure } from "../../../src/engagement/browser";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { planBrowserReciprocity, planFollowReturn } from "../../../src/engagement/reciprocity-browser";
import { runBrowserReciprocity, runFollowerOnly, runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { connection, harness, media, user, now as nativeNow } from "../native-api/read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_800_000_000_000, DAY = 86_400_000;
let dir: string;
beforeEach(async () => { dir = await createTempDir("account-quality-"); });
afterEach(async () => { await removeTempDir(dir); });
// Synthetic timelines reflect observed exchange vocabulary and context diversity. They are not labels of live handles.
const automated: AccountQualityEvidence = { posts: Array.from({ length: 12 }, (_, i) => ({
  id: String(i + 1), text: `스하리 같이 해요 맞팔 오시면 반하리 ${i}`,
  publishedAt: NOW - i * 2 * 3_600_000, original: true,
})) };
const human: AccountQualityEvidence = { posts: [
  { id: "21", text: "오늘 아침에 아이랑 공원을 걸었는데 작은 도토리를 주워서 집에 가져왔어요." },
  { id: "22", text: "어제 퇴근하고 엄마랑 된장찌개 끓였어요. 두부를 너무 많이 썰어서 냄비가 넘쳤네요." },
  { id: "23", text: "주말 산책 중에 강가에서 새를 봤는데 사진을 못 찍어서 내일 다시 가려고요." },
] };
const candidate = (username = "actor", id = "900"): BrowserCandidate => ({
  username, id, webActorId: String(Number(id) + 1000), text: "오늘 스하리 같이 해요",
  permalink: `https://www.threads.com/@${username}/post/B${id}`,
  evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false },
});
function browser(evidence: (name: string) => AccountQualityEvidence = () => ({})): ThreadsBrowser {
  const unavailable = async () => scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "fixture_unused" } as const, "target");
  return {
    identity: async () => ({ status: "ok", value: "owner" }), discover: async () => ({ status: "ok", value: [] }),
    inboundAuthors: async () => ({ status: "ok", value: [] }), replyCards: async () => ({ status: "ok", value: [] }),
    commenterProof: unavailable, incomingComment: unavailable, replyToComment: unavailable,
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    reactionEvidence: unavailable, latestPost: async name => ({ status: "ok", value: candidate(name) }),
    accountQualityEvidence: async target => ({ status: "ok", value: evidence(target.username) }),
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }), follow: async () => ({ status: "done" }),
    like: async () => ({ status: "done" }), repost: async () => ({ status: "done" }),
    reply: unavailable, close: async () => {},
    followers: async () => ({ status: "ok", value: { ownerId: "100", ownerUsername: "owner", pages: 1, complete: true,
      malformed: 0, members: [{ id: "200", username: "actor", relation: { followedBy: true, following: false, outgoingRequest: false } }] } }),
    planFollowBack: async () => ({ status: "ok", value: "ready" }), followBack: async () => ({ status: "done" }),
  };
}
const ports = (b: ThreadsBrowser) => ({ browser: b, store: createReciprocityStore(dir, "7001"), now: () => NOW });

test("multiple independent automation signals agree; duplicate reason variants count as one family", () => {
  expect(assessAccountQuality(automated)).toMatchObject({ verdict: "likely_automated",
    reasons: ["repeated_text", "repeated_invitation", "regular_cadence", "generic_bait"] });
  expect(assessAccountQuality({ ...automated, posts: automated.posts!.slice(0, 6).map(p => ({ ...p, publishedAt: undefined })) }).verdict)
    .toBe("unknown");
});
test("context-diverse personal originals rank as human; sparse or generic style stays unknown", () => {
  expect(assessAccountQuality(human).verdict).toBe("human");
  for (const evidence of [{}, { bio: "AI bot account" }, { posts: [{ id: "1", text: "스하리 같이 해요" }] },
    { following: 5000, followers: 20 }]) expect(assessAccountQuality(evidence).verdict).toBe("unknown");
});
test("automation declaration plus independent counts evidence blocks; a commercial bio does not", () => {
  expect(assessAccountQuality({ bio: "Automated AI bot account", following: 5000, followers: 10 }).verdict).toBe("likely_automated");
  expect(assessAccountQuality({ bio: "AI 기술과 카페 소식을 전하는 회사입니다" }).verdict).toBe("unknown");
  for (const bio of ["Automation engineer and AI researcher", "Not an AI bot account", "자동화 계정 아님"]) {
    expect(assessAccountQuality({ bio, following: 5000, followers: 10 }).verdict).toBe("unknown");
  }
});
test("burst cadence and repetition do not label a normal exchange invitation alone", () => {
  const result = assessAccountQuality({ posts: automated.posts!.map((p, i) => ({ ...p, publishedAt: NOW - i * 1000 })) });
  expect(result.verdict).toBe("likely_automated");
  expect(result.reasons).toContain("burst_cadence");
  expect(assessAccountQuality({ posts: automated.posts!.map((p, i) => ({ ...p, publishedAt: NOW - i * 30 * DAY })) }).verdict)
    .toBe("unknown");
});
test("quality ranking is stable, puts humans first and never discards unknown by itself", async () => {
  const p = ports(browser(name => name === "human" ? human : name === "bot" ? automated : {}));
  const ranked = await rankQualityCandidates(p, [candidate("unknown", "901"), candidate("bot", "902"), candidate("human", "903")]);
  expect(ranked.status).toBe("ok");
  if (ranked.status === "ok") expect(ranked.value.map(r => [r.candidate.username, r.quality.verdict]))
    .toEqual([["human", "human"], ["unknown", "unknown"], ["bot", "likely_automated"]]);
});
test("one compact event and one metadata read cover repeated checks of the same author", async () => {
  const rows: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation(line => { rows.push(JSON.parse(String(line))); });
  try {
    const b = browser(), p = ports(b);
    let reads = 0;
    b.accountQualityEvidence = async () => { reads++; return { status: "ok", value: {} }; };
    await accountQuality(p, candidate());
    await accountQuality(p, candidate());
    expect(reads).toBe(1);
    expect(rows).toEqual([{ event: "account_quality", authorId: "1900", verdict: "unknown", score: 50,
      reasons: ["insufficient_evidence"] }]);
  } finally { log.mockRestore(); }
});
test("proactive runner skips automation and selects the human before the first unknown", async () => {
  const b = browser(name => name === "person" ? human : name === "bot" ? automated : {});
  b.discover = async () => ({ status: "ok", value: [candidate("unknown", "901"), candidate("bot", "902"), candidate("person", "903")] });
  const run = await runBrowserReciprocity({ owner: "owner", persona: "eunji", queries: ["스하리"], limit: 5, execute: false }, ports(b));
  expect(run.value).toMatchObject({ status: "planned", candidate: { username: "person" } });
});
test("cached automated authors cannot consume discovery's included-result budget and hide people", async () => {
  const b = browser(name => name === "person" ? human : {});
  const p = ports(b);
  await p.store.accountQuality!.save([{ authorId: "1901", assessedAt: NOW, verdict: "likely_automated", score: 5,
    reasons: ["repeated_text", "regular_cadence", "generic_bait"] }]);
  b.discover = async (_query, limit, include) => ({ status: "ok",
    value: [candidate("bot", "901"), candidate("person", "902")].filter(p => include?.(p) !== false).slice(0, limit) });
  const run = await runBrowserReciprocity({ owner: "owner", persona: "eunji", queries: ["스하리"], limit: 1, execute: false }, p);
  expect(run.value).toMatchObject({ status: "planned", candidate: { username: "person" } });
});
test("automated incoming actors cannot earn follow-backs or return bundles, but unknown remains admissible", async () => {
  const p = ports(browser(() => automated));
  const target = { ...candidate(), source: "inbound" as const };
  expect(await planBrowserReciprocity(target, p)).toMatchObject({ status: "blocked", outcome: { detail: "account_quality_automated" } });
  expect(await planFollowReturn({ id: "200", username: "actor", observedAt: NOW }, p))
    .toMatchObject({ status: "skipped", reason: "account_quality_automated" });
  const run = await runFollowerOnly({ owner: "owner", limit: 5, execute: true }, p);
  expect(run.value).toMatchObject({ status: "no_action", followers: { skipped: { account_quality_automated: 1 } } });
  expect((await p.store.read()).followReturns).toBeUndefined();
  const q = ports(browser());
  expect(await planBrowserReciprocity({ ...candidate("unknown", "901"), source: "inbound" }, q)).toMatchObject({ status: "planned" });
});
test.each(["human", "likely_automated", "unknown"] as const)("durable %s cache expires exactly at its TTL and bounds profile reads", async verdict => {
  const path = join(dir, "quality.json"), cache = createQualityCache(path, "7001");
  await cache.save([{ authorId: "1900", assessedAt: NOW, verdict, score: 50, reasons: ["insufficient_evidence"] }]);
  let calls = 0, clock = NOW + QUALITY_TTL[verdict] - 1;
  const b = browser(); b.accountQualityEvidence = async () => { calls++; return { status: "ok", value: {} }; };
  const p = { browser: b, store: { accountQuality: cache }, now: () => clock };
  expect(await accountQuality(p, candidate())).toMatchObject({ status: "ok", value: { verdict } });
  expect(calls).toBe(0);
  clock++;
  // A new process/adapter must also see the exact durable expiration boundary.
  const next = browser(); next.accountQualityEvidence = b.accountQualityEvidence;
  await accountQuality({ ...p, browser: next }, candidate());
  await accountQuality({ ...p, browser: next }, candidate());
  expect(calls).toBe(1);
  expect((await cache.read())[0]?.assessedAt).toBe(clock);
});
test("corrupt and cross-account cache files are ignored and atomically replaced without crashing", async () => {
  const path = join(dir, "quality.json"), cache = createQualityCache(path, "7001");
  for (const text of ["{", JSON.stringify({ version: 1, accountId: "wrong", entries: [] }),
    JSON.stringify({ version: 1, accountId: "7001", entries: [{ authorId: "1", assessedAt: 0, verdict: "bot", score: 0, reasons: [] }] })]) {
    await writeFile(path, text);
    expect(await cache.read()).toEqual([]);
    await accountQuality({ browser: browser(), store: { accountQuality: cache }, now: () => NOW }, candidate());
    expect(parseQualityCache(JSON.parse(await readFile(path, "utf8")), "7001")).not.toBeNull();
  }
});
test("missing target profile and quality-only rate limits are unknown; account identity still stops", async () => {
  const b = browser();
  b.accountQualityEvidence = async () => scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "no_bio" }, "target");
  expect(await accountQuality(ports(b), candidate())).toMatchObject({ status: "ok", value: { verdict: "unknown" } });
  const held = browser();
  held.accountQualityEvidence = async () => ({ status: "blocked", reason: "rate_limit", detail: "provider_wait" });
  expect(await accountQuality(ports(held), candidate("held", "901"))).toMatchObject({
    status: "ok", value: { verdict: "unknown", reasons: ["profile_unavailable"] },
  });
  const mismatched = browser();
  mismatched.accountQualityEvidence = async () => ({ status: "blocked", reason: "identity_mismatch", detail: "wrong_viewer" });
  expect(await accountQuality(ports(mismatched), candidate("wrong", "902"))).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
});
test("native quality reuses metadata and posts already read without another profile query", async () => {
  const actor = { ...user(), biography: "AI bot account", follower_count: 10, following_count: 5000 };
  const post = media("64", actor);
  const h = harness({ scripts: [post], byPath: { "/@actor": [actor], "/@actor/post/BA": [post] },
    payloads: {
      BarcelonaProfileThreadsTabDirectQuery: [{ data: { xdt_text_app_user: { id: "200" },
        mediaData: connection([{ thread_items: [{ post }] }]) } }],
      BarcelonaProfilePageDirectQuery: [{ data: { user: actor } }],
    } });
  const reader = createNativeApiReader(h.context);
  expect(await reader.port.latestPost("actor")).toMatchObject({ status: "ok" });
  const q = await reader.port.accountQualityEvidence!({ username: "actor", webActorId: "200" });
  expect(q).toMatchObject({ status: "ok", value: { bio: "AI bot account", followers: 10, following: 5000,
    posts: [{ id: post.fbid, text: "hello", original: true }] } });
  expect(h.executions.map(e => e.name)).toEqual(["BarcelonaProfileThreadsTabDirectQuery"]);
  expect(nativeNow).toBe(NOW);
});

test.each(["module", "timeout", "malformed", "rate_limit"] as const)(
  "unavailable advisory profile is unknown and cached across worker instances: %s", async failure => {
    let reads = 0, at = NOW;
    const cache = createQualityCache(join(dir, "advisory.json"), "7001"), rows: unknown[] = [];
    const log = spyOn(console, "error").mockImplementation(line => { rows.push(JSON.parse(String(line))); });
    const makeBrowser = () => {
      const b = browser();
      b.accountQualityEvidence = async () => {
        reads++;
        if (failure === "timeout") throw new Error("fixture_profile_timeout");
        if (failure === "malformed") return { status: "ok", value: JSON.parse('{"posts":null,"bio":42}') };
        return scopedReadFailure({ status: "blocked",
          reason: failure === "rate_limit" ? "rate_limit" : "missing_data",
          detail: "native_read_module_unavailable" }, "instance");
      };
      return b;
    };
    try {
      const p = { browser: makeBrowser(), store: { accountQuality: cache }, now: () => at };
      expect(await accountQuality(p, candidate())).toMatchObject({
        status: "ok", value: { verdict: "unknown", reasons: ["profile_unavailable"] },
      });
      await accountQuality(p, candidate());
      expect(rows).toHaveLength(1);
      at += 30 * 60_000 - 1;
      await accountQuality({ ...p, browser: makeBrowser() }, candidate());
      expect(reads).toBe(1);
      at++;
      await accountQuality(p, candidate());
      expect(reads).toBe(2);
    } finally { log.mockRestore(); }
  });

test.each(["exchange", "invitations", "followers"] as const)(
  "%s keeps processing when the advisory profile module is unavailable", async path => {
    const b = browser(), effects: string[] = [];
    b.accountQualityEvidence = async () => scopedReadFailure({
      status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable",
    }, "instance");
    b.discover = async () => ({ status: "ok", value: [candidate()] });
    for (const step of ["follow", "like", "repost", "followBack"] as const)
      b[step] = async () => { effects.push(step); return { status: "done" }; };
    b.reply = async () => {
      effects.push("reply");
      return { status: "done", permalink: "https://www.threads.com/@owner/post/Receipt" };
    };
    const p = { ...ports(b), owner: "owner", writeComment: async () => "같이 이야기 나누자" };
    const options = { owner: "owner", persona: "eunji" as const, personaContext: async () => undefined,
      queries: ["스하리"], limit: 5, execute: true };
    const result = path === "exchange" ? await runBrowserReciprocity(options, p) :
      path === "invitations" ? await runInvitationFirst(options, p) : await runFollowerOnly(options, p);
    expect(result).toMatchObject({ code: 0, value: {
      status: path === "followers" ? "follow_back_recorded" : "recorded",
    } });
    expect(effects).toEqual(path === "followers" ? ["followBack"] : ["follow", "like", "repost", "reply"]);
    if (path === "followers") expect((await p.store.read()).followReturns).toMatchObject([{ status: "succeeded" }]);
  });

test("an optional native profile module failure cannot poison subsequent canonical reads", async () => {
  const h = harness({ missing: ["BarcelonaProfilePageDirectQuery"],
    nativeModules: { JSResourceForInteraction: () => ({ load: () => new Promise<never>(() => {}) }) },
    readiness: { event: "timeline", initialReadyState: "complete", scripts: [],
      steps: [{ at: 30_000, event: "checkpoint" }] } });
  const reader = createNativeApiReader(h.context);
  expect(await reader.port.accountQualityEvidence!({ username: "actor", webActorId: "200" }))
    .toMatchObject({ status: "blocked", detail: "native_read_module_unavailable" });
  expect(await reader.port.identity()).toEqual({ status: "ok", value: "owner" });
  expect(h.navigations).toEqual(["/@actor", "/@owner"]);
  expect(h.deadlines).toEqual([30_000]);
});

test("an optional profile transport exception cannot stop its native context", async () => {
  const h = harness();
  const reader = createNativeApiReader({ ...h.context, navigate: async path => {
    if (path === "/@actor") throw new Error("fixture_profile_timeout");
    return h.context.navigate(path);
  } });
  expect(await reader.port.accountQualityEvidence!({ username: "actor", webActorId: "200" }))
    .toMatchObject({ status: "blocked" });
  expect(await reader.port.identity()).toEqual({ status: "ok", value: "owner" });
});

test("a provider wait observed during advisory profiling still holds required native work", async () => {
  const h = harness({ byPath: { "/@actor": [user()] }, payloads: {
    BarcelonaProfilePageDirectQuery: [{ errors: [{ code: 1675004, extensions: { retry_after: 60 } }] }],
  } });
  const reader = createNativeApiReader(h.context), b = browser();
  b.accountQualityEvidence = reader.port.accountQualityEvidence;
  expect(await accountQuality(ports(b), { username: "actor", webActorId: "200" })).toMatchObject({
    status: "ok", value: { verdict: "unknown", reasons: ["profile_unavailable"] },
  });
  expect(await reader.port.identity()).toMatchObject({ status: "blocked", reason: "rate_limit" });
  expect(h.waits).toEqual([NOW + 60_000]);
  expect(h.navigations).toEqual(["/@actor"]);
});

test("a required profile resource gap blocks that target without poisoning identity or unrelated relationship proof", async () => {
  const query = "BarcelonaProfilePageDirectQuery";
  const artifact = { kind: "Request", params: { id: "123456789", name: query, operationKind: "query" },
    operation: { argumentDefinitions: ["userID", "showLinkedIGStats"].map(name => ({ name })) } };
  const h = harness({
    nativeModules: {
      get [`${query}.graphql`]() { return h.navigations[h.navigations.length - 1] === "/@other" ? artifact : undefined; },
      get [`${query}.threads.graphql`]() { return h.navigations[h.navigations.length - 1] === "/@other" ? artifact : undefined; },
      JSResourceForInteraction: () => ({ load: () => new Promise<never>(() => {}) }),
    },
    payloads: { [query]: [{ data: { user: user("201", "other") } }] },
    readiness: { event: "timeline", initialReadyState: "complete", scripts: [],
      steps: [{ at: 30_000, event: "checkpoint" }] } });
  const reader = createNativeApiReader(h.context);
  const failed = await reader.port.relationship!({ id: "200", username: "actor" });
  expect(failed).toMatchObject({ status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable" });
  if (failed.status !== "blocked") throw new Error("required relationship proof unexpectedly available");
  expect(readFailureScope(failed)).toBe("target");
  expect(await reader.port.identity()).toEqual({ status: "ok", value: "owner" });
  expect(await reader.port.relationship!({ id: "201", username: "other" })).toMatchObject({
    status: "ok", value: { ownerId: "100", ownerUsername: "owner", targetId: "201", targetUsername: "other",
      relation: { following: false, followedBy: true, outgoingRequest: false } },
  });
  expect(await reader.port.relationship!({ id: "200", username: "actor" })).toMatchObject({
    status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable",
  });
  expect(h.navigations).toEqual(["/@actor", "/@owner", "/@other", "/@actor"]);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test("an already following actor does not need advisory profile evidence", async () => {
  const b = browser();
  b.planFollowBack = async () => ({ status: "ok", value: "already" });
  b.accountQualityEvidence = async () => { throw new Error("unnecessary_profile_read"); };
  expect(await planFollowReturn({ id: "200", username: "actor", observedAt: NOW }, ports(b)))
    .toMatchObject({ status: "skipped", reason: "already_following" });
});
