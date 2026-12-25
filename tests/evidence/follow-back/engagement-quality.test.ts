import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { assessAccountQuality, createQualityCache, isLowQualityDiscoveryAccount, type AccountQualityEvidence } from "../../../src/engagement/account-quality";
import type { BrowserCandidate, DiscoveryHint, ReactionCard, ThreadsBrowser } from "../../../src/engagement/browser";
import { scopedReadFailure } from "../../../src/engagement/browser";
import { runAllInteractions, runBrowserReciprocity, runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { createReciprocityStore, DAY_MS, evaluateAcknowledgement, evaluateReciprocity, reengageCooldownMs } from "../../../src/engagement/reciprocity-journal";
import { buyerTopicText, isCommercialDiscoveryHandle, validateBrowserReciprocityTarget } from "../../../src/engagement/reciprocity-source";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_800_000_000_000, OWNER = "demo_acct", ACCOUNT = "7001", ORIGIN = "https://www.threads.com";
let dir: string;
beforeEach(async () => { dir = await createTempDir("engagement-quality-"); });
afterEach(async () => { await removeTempDir(dir); });

const post = (username: string, id: string, text = "오늘도 스하리 같이 해요", webActorId = String(9000 + id.charCodeAt(0))): BrowserCandidate => ({
  id, username, webActorId, text, permalink: `${ORIGIN}/@${username}/post/P${id}`,
  evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false },
});

function fakeBrowser(overrides: Partial<ThreadsBrowser> = {}): ThreadsBrowser {
  const unavailable = async () => scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "unused" } as const, "target");
  return {
    identity: async () => ({ status: "ok", value: OWNER }),
    discover: async () => ({ status: "ok", value: [] }),
    inboundAuthors: async () => ({ status: "ok", value: [] }),
    replyCards: async () => ({ status: "ok", value: [] }),
    commenterProof: unavailable,
    incomingComment: unavailable,
    replyToComment: async c => ({ status: "done", permalink: `${ORIGIN}/@${OWNER}/post/Ack${c.evidence.replyId}` }),
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    reactionEvidence: unavailable,
    latestPost: async u => ({ status: "ok", value: post(u, "7001") }),
    accountQualityEvidence: async () => ({ status: "ok", value: {} }),
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: async () => ({ status: "done" }),
    like: async () => ({ status: "done" }),
    repost: async () => ({ status: "done" }),
    reply: async target => ({ status: "done", permalink: `${ORIGIN}/@${OWNER}/post/R${target.id}` }),
    close: async () => {},
    followers: async () => ({ status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0 } }),
    planFollowBack: async () => ({ status: "ok", value: "ready" }),
    followBack: async () => ({ status: "done" }),
    ...overrides,
  };
}

test("excluded commercial, affiliate link and spam posts are skipped even when unfilteredInvitation is set", () => {
  for (const text of [
    "스하리 같이 해요 쿠팡 특가 정리 https://link.coupang.com/a/xyz",
    "쿠팡 파트너스 활동으로 수수료 받는 스하리 글",
    "코인 선물 리딩방 스하리 환영",
    "소액 대출 문의 스하리 = 반하리",
  ]) {
    expect(validateBrowserReciprocityTarget(post("alice", "8001", text), {
      owner: OWNER, source: "discovery", now: NOW, unfilteredInvitation: true,
    })).toEqual({ status: "skipped", reason: "content" });
  }
});

test("commercial handles and commercial_promo bios are filtered in discovery while normal users pass and inbound stays untouched", async () => {
  for (const handle of ["salimdealradar", "taeo_saju", "brainchild.works.official", "honeytip__item_pick", "aishopping_pick", "fox.solution.official"]) {
    expect(isCommercialDiscoveryHandle(handle)).toBe(true);
  }
  for (const handle of ["eunji_daily", "minsu.99", "official_fan_diary"]) {
    expect(isCommercialDiscoveryHandle(handle)).toBe(handle.startsWith("official_"));
  }
  expect(assessAccountQuality({ bio: "쿠팡 파트너스 활동으로 일정액의 수수료를 제공받습니다" })).toMatchObject({
    verdict: "unknown", reasons: ["commercial_promo"],
  });
  const promoWithPersonal: AccountQualityEvidence = {
    bio: "사주 상담 봐드려요 문의 DM",
    posts: [
      { id: "1", text: "오늘 아침에 산책하면서 찍은 하늘 너무 예쁘네요 진짜 기분 좋아요." },
      { id: "2", text: "어제 퇴근하고 엄마랑 같이 저녁 먹었는데 너무 맛있었어요." },
      { id: "3", text: "주말 나들이 가기 전에 커피 한 잔 마시는 시간이 제일 좋아요." },
    ],
  };
  expect(assessAccountQuality(promoWithPersonal)).toMatchObject({ verdict: "unknown", reasons: ["commercial_promo"] });

  const store = createReciprocityStore(dir, ACCOUNT);
  const bios: Record<string, string> = {
    promo_user: "생활꿀팁 핫딜 공유 채널입니다",
    normal_user: "일상 기록하는 직장인입니다",
  };
  const browser = fakeBrowser({
    discover: async () => ({
      status: "ok",
      value: [post("salimdealradar", "8001"), post("promo_user", "8002"), post("normal_user", "8003")],
    }),
    accountQualityEvidence: async target => ({ status: "ok", value: { bio: bios[target.username] ?? "" } }),
  });
  const res = await runBrowserReciprocity({ owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 10, execute: false },
    { browser, store, now: () => NOW });
  expect(res.value).toMatchObject({ status: "planned", candidate: { username: "normal_user" } });

  // Cached commercial_promo stays excluded by qualityDiscoveryFilter in subsequent discovery runs, yet never blocks inbound.
  await createQualityCache(join(dir, `reciprocity-${ACCOUNT}-account-quality.json`), ACCOUNT).save([
    { authorId: "9056", assessedAt: NOW, verdict: "unknown", score: 50, reasons: ["commercial_promo"] },
  ]);
  const inboundRes = await runBrowserReciprocity({ owner: OWNER, persona: "eunji", queries: [], limit: 5, execute: false },
    {
      browser: fakeBrowser({
        inboundAuthors: async () => ({ status: "ok", value: ["promo_user"] }),
        latestPost: async () => ({ status: "ok", value: post("promo_user", "8002", "오늘도 스하리 같이 해요", "9056") }),
        accountQualityEvidence: async () => ({ status: "ok", value: { bio: bios.promo_user } }),
      }),
      store, now: () => NOW,
    });
  expect(inboundRes.value).toMatchObject({ status: "planned", candidate: { username: "promo_user" } });
});

test("re-engagement requires mutual follow (followedBy !== false) and uses progressive 24h -> 3d -> 7d cooldown", async () => {
  expect([reengageCooldownMs(1), reengageCooldownMs(2), reengageCooldownMs(3), reengageCooldownMs(5)])
    .toEqual([DAY_MS, 3 * DAY_MS, 7 * DAY_MS, 7 * DAY_MS]);

  const store = createReciprocityStore(dir, ACCOUNT);
  const recordEntry = async (id: string, at: number, reengage: boolean) => {
    expect(await store.lock()).toBe(true);
    try {
      const plan = evaluateReciprocity(await store.read(), {
        accountId: ACCOUNT, source: "discovery", targetUsername: "alice", targetWebId: "9001", postId: id, now: at, cap: null,
        ...(reengage ? { reengage: true as const } : {}),
      });
      if (plan.status !== "planned") throw new Error(plan.status);
      await store.save(plan.journal, { cap: null });
      const done = { ...plan.entry, status: "succeeded" as const, completedAt: at + 100,
        actions: { follow: "already" as const, like: "done" as const, repost: "done" as const } };
      await store.save({ ...plan.journal, updatedAt: at + 100, entries: [...plan.journal.entries.slice(0, -1), done] });
    } finally { await store.unlock(); }
  };

  // Unrequited follow (followedBy: false) is skipped as reengage_not_mutual
  await recordEntry("8001", NOW - 10 * DAY_MS, false);
  const unrequited = await runInvitationFirst(
    { owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 5, execute: false },
    {
      browser: fakeBrowser({
        discover: async () => ({ status: "ok", value: [post("alice", "8002", "오늘도 스하리 같이 해요", "9001")] }),
        plan: async () => ({ status: "ok", value: { follow: "already", like: "ready",
          followOrigin: { followedBy: false, following: true, outgoingRequest: false, observedAt: NOW } } }),
      }),
      store, now: () => NOW,
    },
    false,
  );
  expect(unrequited.value).toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "reengage_not_mutual" }] });

  // Mutual follow succeeds, and 2nd -> 3rd reengage enforces 3-day then 7-day cooldown
  await recordEntry("8002", NOW - 5 * DAY_MS, true); // 2 confirmed entries total, latest 5d after 8001 -> needs 3d!
  expect(evaluateReciprocity(await store.read(), {
    accountId: ACCOUNT, source: "discovery", targetUsername: "alice", targetWebId: "9001", postId: "8003", now: NOW - 3 * DAY_MS, cap: null, reengage: true,
  }).status).toBe("author_cooldown");
  expect(evaluateReciprocity(await store.read(), {
    accountId: ACCOUNT, source: "discovery", targetUsername: "alice", targetWebId: "9001", postId: "8003", now: NOW - 2 * DAY_MS + 1000, cap: null, reengage: true,
  }).status).toBe("planned");
  await recordEntry("8003", NOW, true); // 3 confirmed entries total, latest at NOW -> needs 7d!
  expect(evaluateReciprocity(await store.read(), {
    accountId: ACCOUNT, source: "discovery", targetUsername: "alice", targetWebId: "9001", postId: "8004", now: NOW + 4 * DAY_MS, cap: null, reengage: true,
  }).status).toBe("author_cooldown");
  expect(evaluateReciprocity(await store.read(), {
    accountId: ACCOUNT, source: "discovery", targetUsername: "alice", targetWebId: "9001", postId: "8004", now: NOW + 7 * DAY_MS + 1000, cap: null, reengage: true,
  }).status).toBe("planned");
});

test("dedicated comments worker acks no longer starve inbound reactors in exchange rotation", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  expect(await store.lock()).toBe(true);
  try {
    // Recent discovery entry + newer dedicated comments ack: previously made reactors look newest!
    const discPlan = evaluateReciprocity(await store.read(), {
      accountId: ACCOUNT, source: "discovery", targetUsername: "bob", postId: "8001", now: NOW - 10_000, cap: null,
    });
    if (discPlan.status !== "planned") throw new Error("plan");
    const withDisc = {
      ...discPlan.journal,
      updatedAt: NOW - 5000,
      entries: [{ ...discPlan.entry, status: "succeeded" as const, completedAt: NOW - 5000,
        actions: { follow: "done" as const, like: "done" as const, repost: "done" as const } }],
    };
    await store.save(discPlan.journal, { cap: null });
    await store.save(withDisc);
    const ackPlan = evaluateAcknowledgement(await store.read(), {
      accountId: ACCOUNT,
      proof: { commenter: "carol", parentId: "5001", parentPermalink: `${ORIGIN}/@${OWNER}/post/Own1`,
        replyId: "6001", replyPermalink: `${ORIGIN}/@carol/post/C6001`, repliedAt: NOW - 2000, observedAt: NOW - 1500 },
      incomingText: "스하리~", text: "반가워", now: NOW - 1200,
    });
    if (ackPlan.status !== "planned") throw new Error(ackPlan.status);
    await store.save(ackPlan.journal, { cap: null });
    const ackDone = { ...ackPlan.acknowledgement, status: "succeeded" as const, completedAt: NOW - 1000,
      comment: { status: "done" as const, text: "반가워", permalink: `${ORIGIN}/@${OWNER}/post/Ack6001` } };
    await store.save({ ...ackPlan.journal, updatedAt: NOW - 1000,
      acknowledgements: [...(ackPlan.journal.acknowledgements ?? []).slice(0, -1), ackDone] });
  } finally { await store.unlock(); }

  const calls: string[] = [];
  const res = await runAllInteractions(
    { owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 5, execute: true, invitations: true },
    {
      browser: fakeBrowser({
        activityCards: async () => {
          calls.push("activity");
          return { status: "ok", value: { cards: 1, items: [{ kind: "like", actor: "dana", parentPath: `/@${OWNER}/post/Own1`, cardAt: NOW - 500, others: 0 } satisfies ReactionCard], ignored: [] } };
        },
        reactionEvidence: async card => ({ status: "ok", value: {
          source: "threads-activity-card", kind: "like", actor: card.actor, cardAt: card.cardAt,
          parentId: "5001", parentPermalink: `${ORIGIN}/@${OWNER}/post/Own1`,
        } }),
        latestPost: async u => ({ status: "ok", value: post(u, "8999", "오늘도 스하리 같이 해요") }),
        discover: async () => { calls.push("discover"); return { status: "ok", value: [post("eve", "8777")] }; },
      }),
      store, now: () => NOW, incomingCommentOwner: "dedicated",
      writeComment: async () => "반가워 같이 소통하자",
    },
  );
  expect(res.value).toMatchObject({ status: "recorded", entry: { source: "inbound", targetUsername: "dana" } });
  expect(calls).toEqual(["activity"]);
});

test("lazyDiscovery prioritizes fresh actors normally and reengage actors during follow holds", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  expect(await store.lock()).toBe(true);
  try {
    const plan = evaluateReciprocity(await store.read(), {
      accountId: ACCOUNT, source: "discovery", targetUsername: "engaged_user", targetWebId: "9001",
      postId: "8001", now: NOW - 2 * DAY_MS, cap: null,
    });
    if (plan.status !== "planned") throw new Error("plan");
    await store.save(plan.journal, { cap: null });
    await store.save({
      ...plan.journal, updatedAt: NOW - 2 * DAY_MS + 100,
      entries: [{ ...plan.entry, status: "succeeded", completedAt: NOW - 2 * DAY_MS + 100,
        actions: { follow: "done", like: "done", repost: "done" } }],
    });
  } finally { await store.unlock(); }

  const makeHint = (username: string, id: string, webActorId: string, log: string[]): DiscoveryHint => ({
    id, username, webActorId,
    verify: async () => { log.push(username); return { status: "ok", value: post(username, id, "오늘도 스하리 같이 해요", webActorId) }; },
  });

  const normalLog: string[] = [];
  await runInvitationFirst(
    { owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 5, execute: true, deadlineAt: NOW + 600_000 },
    {
      browser: fakeBrowser({
        discoverHints: async () => ({ status: "ok", value: [
          makeHint("engaged_user", "8101", "9001", normalLog),
          makeHint("fresh_user", "8102", "9002", normalLog),
        ] }),
        plan: async () => ({ status: "ok", value: { follow: "already", like: "ready",
          followOrigin: { followedBy: true, following: true, outgoingRequest: false, observedAt: NOW } } }),
      }),
      store, now: () => NOW, writeComment: async () => "반가워 새로운 글 잘 읽었어",
    },
    false,
  );
  expect(normalLog).toEqual(["fresh_user", "engaged_user"]);

  const waitLog: string[] = [];
  await runInvitationFirst(
    { owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 5, execute: true, deadlineAt: NOW + 600_000, followRetryAt: NOW + 300_000 },
    {
      browser: fakeBrowser({
        discoverHints: async () => ({ status: "ok", value: [
          makeHint("fresh_user_2", "8103", "9003", waitLog),
          makeHint("engaged_user", "8104", "9001", waitLog),
        ] }),
        plan: async target => target.username === "fresh_user_2"
          ? scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "follow_provider_wait" } as const, "target")
          : { status: "ok", value: { follow: "already", like: "ready",
              followOrigin: { followedBy: true, following: true, outgoingRequest: false, observedAt: NOW } } },
      }),
      store, now: () => NOW, writeComment: async () => "다시 들렀어",
    },
    false,
  );
  expect(waitLog).toEqual(["engaged_user", "fresh_user_2"]);
});

test("lazyDiscovery checks 자취·살림·쇼핑 invitations first inside the fresh group and keeps 또하리 actors after it", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  expect(await store.lock()).toBe(true);
  try {
    const plan = evaluateReciprocity(await store.read(), {
      accountId: ACCOUNT, source: "discovery", targetUsername: "engaged_user", targetWebId: "9001",
      postId: "8001", now: NOW - 2 * DAY_MS, cap: null,
    });
    if (plan.status !== "planned") throw new Error("plan");
    await store.save(plan.journal, { cap: null });
    await store.save({
      ...plan.journal, updatedAt: NOW - 2 * DAY_MS + 100,
      entries: [{ ...plan.entry, status: "succeeded", completedAt: NOW - 2 * DAY_MS + 100,
        actions: { follow: "done", like: "done", repost: "done" } }],
    });
  } finally { await store.unlock(); }

  const log: string[] = [];
  const hint = (username: string, id: string, webActorId: string, searchText?: string): DiscoveryHint => ({
    id, username, webActorId, ...(searchText === undefined ? {} : { searchText }),
    verify: async () => {
      log.push(username);
      return { status: "ok", value: post(username, id, searchText ?? "오늘도 스하리 같이 해요", webActorId) };
    },
  });
  const comments = ["반가워 글 잘 읽었어", "자취 얘기 공감돼", "오늘도 같이 힘내자", "다시 들렀어 반가워", "산책길에 들렀구나"];
  await runInvitationFirst(
    { owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 5, execute: true, deadlineAt: NOW + 600_000 },
    {
      browser: fakeBrowser({
        discoverHints: async () => ({ status: "ok", value: [
          hint("engaged_user", "8301", "9001", "자취템 좋아하는 사람 스하리 해요"),
          hint("plain_user", "8302", "9012", "오늘도 스하리 같이 해요"),
          hint("silent_user", "8303", "9013"),
          hint("daily_user", "8305", "9015", "퇴근하고 산책 나왔어 스하리 같이 하자"),
          hint("jachwi_user", "8304", "9014", "자취 3년차 직장인 스하리 해요"),
        ] }),
        plan: async () => ({ status: "ok", value: { follow: "already", like: "ready",
          followOrigin: { followedBy: true, following: true, outgoingRequest: false, observedAt: NOW } } }),
      }),
      store, now: () => NOW, writeComment: async () => comments.shift() ?? "반가워",
    },
    false,
  );
  // Fresh actors lead, with the buyer topic followed by the everyday invitation and stable ties.
  expect(log).toEqual(["jachwi_user", "daily_user", "plain_user", "silent_user", "engaged_user"]);
  expect([
    buyerTopicText("살림 브이로그 하는 주부예요 스하리"),
    buyerTopicText("데스크 셋업이랑 핫딜 모으는 중 스하리"),
    buyerTopicText("직장인 밀프렙 영양제 정리 수납 스하리"),
    buyerTopicText("올리브영 신혼집 추천템 같이 봐요 스하리"),
    buyerTopicText("로봇청소기랑 오늘의집 침구 구매후기 남기는 집사예요 스하리"),
    buyerTopicText("맥북이랑 멀티탭 데스크테리어 꾸미는 중 스하리"),
    buyerTopicText("오늘도 스하리 같이 해요"),
    buyerTopicText(undefined),
  ]).toEqual([true, true, true, true, true, true, false, false]);
});

test("generic_bait and following_outlier reciprocity farms and spam handles/bios are skipped in discovery while inbound stays untouched", async () => {
  for (const handle of ["daily_seuhari", "banhari_club", "matpal_zone", "smartstore_kr", "gonggu_home", "f4f.threads"]) {
    expect(isCommercialDiscoveryHandle(handle)).toBe(true);
  }
  for (const text of [
    "스하리 같이 해요 재택 부업 문의 DM 주세요",
    "스하리 환영 체험단 모집 원고료 지급",
    "스하리 해요 사주 상담 오픈 채팅 링크",
  ]) {
    expect(validateBrowserReciprocityTarget(post("alice", "8801", text), {
      owner: OWNER, source: "discovery", now: NOW, unfilteredInvitation: true,
    })).toEqual({ status: "skipped", reason: "content" });
  }
  for (const bio of ["재택 부업 문의 오픈채팅", "공동구매 문의 DM", "스마트스토어 운영 대표", "비즈니스 문의 이메일"]) {
    expect(assessAccountQuality({ bio })).toMatchObject({ verdict: "unknown", reasons: ["commercial_promo"] });
  }

  const baitFarm: AccountQualityEvidence = {
    posts: Array.from({ length: 6 }, (_, i) => ({
      id: String(700 + i),
      text: `스하리 같이 해요 맞팔 반하리 소통 환영 ${i}`,
      original: true,
    })),
  };
  const followFarm: AccountQualityEvidence = { following: 4000, followers: 20 };
  const baitQuality = assessAccountQuality(baitFarm);
  const followQuality = assessAccountQuality(followFarm);
  expect(baitQuality).toMatchObject({ verdict: "unknown" });
  expect(baitQuality.reasons).toContain("generic_bait");
  expect(followQuality).toMatchObject({ verdict: "unknown", reasons: ["following_outlier"] });
  expect(isLowQualityDiscoveryAccount(baitQuality)).toBe(true);
  expect(isLowQualityDiscoveryAccount(followQuality)).toBe(true);

  const store = createReciprocityStore(dir, ACCOUNT);
  const evidenceByUser: Record<string, AccountQualityEvidence> = {
    bait_farm: baitFarm,
    follow_farm: followFarm,
    plain_user: { bio: "그냥 소소하게 기록해요" },
    buyer_user: { bio: "자취방 꾸미기 좋아하는 직장인" },
  };
  const browser = fakeBrowser({
    discover: async () => ({
      status: "ok",
      value: [
        post("bait_farm", "8811", "스하리 같이 해요", "9811"),
        post("follow_farm", "8812", "스하리 같이 해요", "9812"),
        post("plain_user", "8813", "오늘도 스하리 같이 해요", "9813"),
        post("buyer_user", "8814", "오늘의집 자취방 정리템 구매후기 써요 스하리 해요", "9814"),
      ],
    }),
    accountQualityEvidence: async target => ({ status: "ok", value: evidenceByUser[target.username] ?? {} }),
  });

  // Non-lazy discovery skips low-quality farms and ranks buyer_user ahead of plain_user within the same quality tier.
  const discoveryRes = await runBrowserReciprocity(
    { owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 10, execute: false },
    { browser, store, now: () => NOW },
  );
  expect(discoveryRes.value).toMatchObject({ status: "planned", candidate: { username: "buyer_user" } });

  // Cached generic_bait and following_outlier stay excluded in subsequent discovery runs via qualityDiscoveryFilter.
  await createQualityCache(join(dir, `reciprocity-${ACCOUNT}-account-quality.json`), ACCOUNT).save([
    { authorId: "9811", assessedAt: NOW, verdict: "unknown", score: 50, reasons: ["generic_bait"] },
    { authorId: "9812", assessedAt: NOW, verdict: "unknown", score: 50, reasons: ["following_outlier"] },
  ]);
  const lazyLog: string[] = [];
  const makeHint = (username: string, id: string, webActorId: string, searchText: string): DiscoveryHint => ({
    id, username, webActorId, searchText,
    verify: async () => { lazyLog.push(username); return { status: "ok", value: post(username, id, searchText, webActorId) }; },
  });
  const lazyRes = await runInvitationFirst(
    { owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 5, execute: true, deadlineAt: NOW + 600_000 },
    {
      browser: fakeBrowser({
        discoverHints: async (_query, _limit, include) => ({
          status: "ok",
          value: [
            makeHint("bait_farm", "8821", "9811", "스하리 같이 해요"),
            makeHint("follow_farm", "8822", "9812", "스하리 같이 해요"),
            makeHint("buyer_user", "8823", "9814", "자취방 정리템 스하리 해요"),
          ].filter(h => include(h)),
        }),
        accountQualityEvidence: async target => ({ status: "ok", value: evidenceByUser[target.username] ?? {} }),
      }),
      store, now: () => NOW, writeComment: async () => "자취방 정리템 얘기 반가워",
    },
    false,
  );
  expect(lazyLog).toEqual(["buyer_user"]);
  expect(lazyRes.value).toMatchObject({ status: "recorded", entry: { targetUsername: "buyer_user", status: "succeeded" } });

  // Inbound returns remain untouched for generic_bait / following_outlier actors.
  const inboundRes = await runBrowserReciprocity(
    { owner: OWNER, persona: "eunji", queries: [], limit: 5, execute: false },
    {
      browser: fakeBrowser({
        inboundAuthors: async () => ({ status: "ok", value: ["bait_farm"] }),
        latestPost: async () => ({ status: "ok", value: post("bait_farm", "8831", "오늘도 스하리 같이 해요", "9811") }),
        accountQualityEvidence: async () => ({ status: "ok", value: baitFarm }),
      }),
      store, now: () => NOW,
    },
  );
  expect(inboundRes.value).toMatchObject({ status: "planned", candidate: { username: "bait_farm" } });
});
