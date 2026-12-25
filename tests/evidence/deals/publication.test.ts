import { expect, spyOn, test } from "bun:test";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { executeApproved, cardAdmission, resolveReviewRuntime } from "../../../src/review/review-publish";
import { executeGraphAutomaticCard, recoverDealReplyPin } from "../../../src/review/graph-publish";
import { dealReplyPinQueue, dispatchApproved, dispatchState } from "../../../src/review/approved-dispatch";
import { dailyPostGate } from "../../../src/content/invitation-photo";
import { cardGenerationGate } from "../../../src/content/card-news-policy";
import { dealReplyPath, incomingDealEvidence, publishDealReply } from "../../../src/review/deal-reply";
import { atomicDealJson, captionDisclosureFirst, DEAL_DISCLOSURE, disclosureFirst } from "../../../src/content/deal-source";
import type { PinReplyResult } from "../../../src/engagement/web-api-pin";
import { mediaIdFromCode } from "../../../src/engagement/web-api-contracts";
import { ownerReviewValid, reviewTransitionAllowed } from "../../../src/review/review";
import { automaticCardEligible, automaticDealEligible, cardAutoPublishOf } from "../../../src/review/card-auto-policy";
import { automaticCardQueue } from "../../../src/review/card-auto-dispatch";
import { activeDealSlot, DEAL_AUTO_SLOTS, dealAutoPublishEnabled, dealCardSpacing, dealDealSpacing, dealGenerationGate, dealImmediate,
  dealPostingWindow, dealPriceChangedIds, dealSlotCheckAt, dealSlotPublishHour, dealSlotPublishWait } from "../../../src/content/deal-publication-policy";
import { recordButtonDecision } from "../../../src/review/review-buttons";
import { callbackData } from "../../../src/review/review-callback";
import { startApprovedDispatchWorker } from "../../../src/review/approved-dispatch-cli";
import { automaticCardPreviewEnabled } from "../../../src/review/card-auto-preview";
import { cardWorld, carouselNetwork } from "../card-news/review-fixture";
import { ACCOUNT, MEDIA_ID, graphTimestamp } from "../approved-graph/fixture";

/** Media PK of the fixture reply permalink /post/DEALREPLY; distinct from its Graph id 99999999. */
const REPLY_WEB_PK = mediaIdFromCode("DEALREPLY")!;
import { dealWorld, NOW, product } from "./fixture";
const EVENING = Date.parse("2026-11-15T20:00:00+09:00");
import { runPublicationAbsence } from "../../../src/content/publication-absence-cli";

async function pinNetwork(options: { lost?: boolean; refused?: boolean; already?: boolean; readback?: boolean;
  lostReply?: boolean; missingTimestamp?: boolean; identityRateLimit?: boolean; mutationRateLimit?: boolean;
  selectedProducts?: Parameters<typeof dealWorld>[4] } = {}) {
  const world = await networkWorld(true, options.lostReply, false, options.missingTimestamp, false, false, false, options.selectedProducts);
  const sessionPath = join(world.root, "web-session.json");
  await writeFile(sessionPath, JSON.stringify({ version: 1,
    account: { webId: ACCOUNT.browserUserId, username: ACCOUNT.username },
    capturedAt: world.clock.now - 1000, expiresAt: world.clock.now + 86_400_000,
    cookie: `sessionid=synthetic; csrftoken=synthetic; ds_user_id=${ACCOUNT.browserUserId}` }), { mode: 0o600 });
  const pins: string[] = [], state = { pinned: options.already ?? false, reads: 0 };
  const bootstrap = '<script type="application/json">' + JSON.stringify({ define: [
    ["BarcelonaSharedData", [], { viewer: { id: ACCOUNT.browserUserId, username: ACCOUNT.username } }],
    ["CurrentUserInitialData", [], { USER_ID: "0" }],
    ["RelayAPIConfigDefaults", [], { actorID: "40004" }],
    ["DTSGInitialData", [], { token: "synthetic_dtsg" }],
    ["LSD", [], { token: "synthetic_lsd" }],
    ["InstagramSecurityConfig", [], { csrf_token: "synthetic_csrf" }],
    ["SiteData", [], { comet_env: 29 }],
    ["SprinkleConfig", [], { param_name: "jazoest", should_randomize: false, version: 2 }],
  ] }) + "</script>";
  const fetch = async (request: Request) => {
    if (new URL(request.url).origin !== "https://www.threads.com") return world.ports.fetch!(request);
    if (request.method === "GET") return options.identityRateLimit
      ? new Response("", { status: 429, headers: { "retry-after": "3600" } }) : new Response(bootstrap);
    const form = new URLSearchParams(await request.text()), variables = JSON.parse(form.get("variables")!);
    if (form.get("doc_id") === "35549034021410458") {
      // The web mutation takes the reply's media PK from its permalink, never the Graph reply id.
      expect(variables).toEqual({ post_id: REPLY_WEB_PK });
      const saved = JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8"));
      expect(saved).toMatchObject({ status: "published", id: "99999999", pin: { status: "reserved" } });
      pins.push(variables.post_id);
      if (options.mutationRateLimit) return Response.json({ errors: [{ code: 1675004 }] },
        { headers: { "retry-after": "3600" } });
      if (options.refused) return Response.json({ data: {
        xdt_api__v1__text_feed__pin_post_to_parent_post: { status: "fail", message: "pin_denied" },
      } });
      state.pinned = options.readback ?? !options.lost;
      if (options.lost) throw new Error("synthetic lost pin receipt");
      return Response.json({ data: { data: { pinned_post_info: { is_pinned_to_parent_post: true } } } });
    }
    expect(form.get("fb_api_req_friendly_name")).toBe("BarcelonaPostPageTargetQuery");
    expect(variables.postID).toBe(REPLY_WEB_PK);
    state.reads++;
    return Response.json({ data: { viewer: { user: { id: ACCOUNT.browserUserId } }, media: {
      pk: REPLY_WEB_PK, user: { pk: ACCOUNT.browserUserId, username: ACCOUNT.username },
      text_post_app_info: { is_reply: true, pinned_post_info: { is_pinned_to_parent_post: state.pinned } },
    } } });
  };
  return { ...world, pins, pinState: state, ports: { ...world.ports, fetch } };
}

test("a confirmed affiliate reply is durably reserved then pinned once through the protected web session", async () => {
  const world = await pinNetwork();
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  expect(world.pins).toEqual([REPLY_WEB_PK]);
  expect(world.pinState.reads).toBe(1);
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8")))
    .toMatchObject({ status: "published", pin: { status: "pinned" } });
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "already_published", dealReply: "published" });
  expect(world.pins).toHaveLength(1);
  expect(world.replies).toHaveLength(1);
});
test.each([{ lostReply: true }, { missingTimestamp: true }])("an unconfirmed affiliate reply never authorizes pinning: %j", async options => {
  const world = await pinNetwork(options);
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "uncertain" });
  expect(world.pins).toHaveLength(0);
});
test("an unknown pin is never retried and a later readback settles it", async () => {
  const world = await pinNetwork({ lost: true });
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8")).pin.status).toBe("unknown");
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "already_published", dealReply: "published" });
  expect(world.pins).toHaveLength(1);
  world.pinState.pinned = true;
  await executeApproved(world.draft.id, world.ports);
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8")).pin.status).toBe("pinned");
  expect(world.pins).toHaveLength(1);
  expect(world.replies).toHaveLength(1);
});
test("comment link guidance follows the exact account, parent and verified pin receipt", async () => {
  const world = await pinNetwork({ lost: true });
  await executeApproved(world.draft.id, world.ports);
  const { drafts } = await world.store.read();
  const parent = { permalink: drafts.find(draft => draft.id === world.draft.id)!.mainPermalink!,
    accountId: ACCOUNT.id, username: ACCOUNT.username, now: () => world.clock.now };
  const evidence = await incomingDealEvidence(drafts, world.dataDir, parent);
  expect(evidence?.pinned).toBe(false);
  expect(evidence?.postedOffers).toEqual(["123", "456", "789"].map(id => ({
    name: `상품 ${id}`, delivery: "로켓배송 · 무료배송", listedPriceWon: 10000, observedAt: new Date(NOW).toISOString(),
  })));
  world.pinState.pinned = true;
  await executeApproved(world.draft.id, world.ports);
  expect(await incomingDealEvidence(drafts, world.dataDir, parent)).toMatchObject({ pinned: true });
  expect(await incomingDealEvidence(drafts, world.dataDir, { ...parent, accountId: "987654" })).toBeUndefined();
  expect(await incomingDealEvidence(drafts, world.dataDir, { ...parent, permalink: parent.permalink + "X" })).toBeUndefined();
  // Unit-priced community deal exposes verifiedOption, delivery and unitPrice to incoming reply grounding.
  const unitWorld = await pinNetwork({ already: true, selectedProducts: [
    product("123", { name: "쿠크다스 케이크 과자", salePrice: 16660, searchQuery: "쿠크다스 케이크 과자 77g 15개" }),
    product("456"), product("789"),
  ] });
  await executeApproved(unitWorld.draft.id, unitWorld.ports);
  const unitDrafts = (await unitWorld.store.read()).drafts;
  const unitEvidence = await incomingDealEvidence(unitDrafts, unitWorld.dataDir, {
    permalink: unitDrafts.find(d => d.id === unitWorld.draft.id)!.mainPermalink!,
    accountId: ACCOUNT.id, username: ACCOUNT.username, now: () => unitWorld.clock.now,
  });
  expect(unitEvidence?.postedOffers?.[0]).toEqual({
    name: "쿠크다스 케이크 과자", verifiedOption: "쿠크다스 케이크 과자 77g × 15개",
    delivery: "로켓배송 · 무료배송", unitPrice: "77g당 약 1111원",
    listedPriceWon: 16660, observedAt: new Date(NOW).toISOString(),
  });
});

test("readback can immediately settle a lost pin response", async () => {
  const world = await pinNetwork({ lost: true, readback: true });
  await executeApproved(world.draft.id, world.ports);
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8")).pin.status).toBe("pinned");
  expect(world.pins).toHaveLength(1);
});
test("an already pinned affiliate reply needs no mutation", async () => {
  const world = await pinNetwork({ already: true });
  await executeApproved(world.draft.id, world.ports);
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8")).pin.status).toBe("pinned");
  expect(world.pins).toHaveLength(0);
});
test("settled recovery pins a published reply once after a web hold expires", async () => {
  const world = await pinNetwork();
  await appendFile(world.envPath, `SNS_WEB_RETRY_AT=${world.clock.now + 60_000}\n`);
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  expect(world.pins).toHaveLength(0);
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8")).pin).toBeUndefined();
  world.clock.now += 60_001;
  await executeApproved(world.draft.id, world.ports);
  await executeApproved(world.draft.id, world.ports);
  expect(world.pins).toHaveLength(1);
  expect(world.replies).toHaveLength(1);
  expect(world.carousel.writes).toHaveLength(7);
});
test("a refused pin leaves publication and affiliate reply confirmed", async () => {
  const world = await pinNetwork({ refused: true });
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  await executeApproved(world.draft.id, world.ports);
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8")))
    .toMatchObject({ status: "published", pin: { status: "refused" } });
  expect(world.pins).toHaveLength(1);
  expect(world.replies).toHaveLength(1);
});

test.each(["identityRateLimit", "mutationRateLimit"] as const)("%s defers pinning and preserves the shared provider hold", async kind => {
  const world = await pinNetwork({ [kind]: true });
  await executeApproved(world.draft.id, world.ports);
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8")).pin)
    .toMatchObject({ status: "deferred", attempts: 1, retryAt: world.clock.now + 60 * 60_000,
      reason: kind === "identityRateLimit" ? "web_identity_rate_limit" : "rate_limited" });
  expect(await readFile(world.envPath, "utf8")).toContain(`SNS_WEB_RETRY_AT=${world.clock.now + 60 * 60_000}`);
  expect(world.pins).toHaveLength(kind === "identityRateLimit" ? 0 : 1);
  expect(world.replies).toHaveLength(1);
});

async function legacyPinWorld() {
  const world = await pinNetwork();
  await appendFile(world.envPath, `SNS_WEB_RETRY_AT=${world.clock.now + 60_000}\n`);
  await executeApproved(world.draft.id, world.ports);
  await dispatchApproved(world.draft.id, world.ports);
  expect(await dispatchState(await resolveReviewRuntime(world.ports), world.draft.id,
    world.draft.ownerReview!.approval!.approvalHash)).toEqual({ state: "handled" });
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8")).pin).toBeUndefined();
  world.clock.now += 60_001;
  await appendFile(world.envPath, "SNS_CARD_AUTO_PUBLISH=false\nSNS_DEAL_AUTO_PUBLISH=false\n");
  return world;
}

test.each(["not_sent", "no_effect"] as const)("%s pins defer, honor deadlines and only read back after five attempts", async status => {
  const world = await legacyPinWorld(), path = dealReplyPath(world.dataDir, world.draft.id);
  const draft = (await world.store.read()).drafts.find(value => value.id === world.draft.id)!;
  let calls = 0, reads = 0;
  const result: PinReplyResult = { status, reason: "provider_error:500:none", retryAt: world.clock.now + 60 * 60_000 };
  const run = () => publishDealReply(draft, world.dataDir, {
    replyText: async () => { throw new Error("must not publish another reply"); },
    post: async () => { throw new Error("confirmed reply must not be rechecked"); },
  }, () => world.clock.now, undefined, async () => ({
    pinnedToParent: async () => { reads++; return false; },
    pinReplyToParent: async () => { calls++; return result; },
  }));
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await run();
    let record = JSON.parse(await readFile(path, "utf8"));
    expect(record.pin).toMatchObject({ status: "deferred", attempts: 1, reason: "provider_error:500:none",
      retryAt: world.clock.now + 60 * 60_000 });
    const runtime = await resolveReviewRuntime(world.ports);
    expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([]);
    await run();
    expect(calls).toBe(1);
    expect(reads).toBe(1);
    world.clock.now = record.pin.retryAt;
    expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([draft.id]);
    for (let attempt = 2; attempt <= 5; attempt++) {
      await run();
      record = JSON.parse(await readFile(path, "utf8"));
      expect(record.pin).toMatchObject({ status: "deferred", attempts: attempt, reason: "provider_error:500:none",
        retryAt: world.clock.now + 30 * 60_000 });
      world.clock.now = record.pin.retryAt;
    }
    await run();
    expect(JSON.parse(await readFile(path, "utf8")).pin).toMatchObject({ ...record.pin, lastCheckedAt: world.clock.now });
    const final = await readFile(path, "utf8");
    await run();
    expect(await readFile(path, "utf8")).toBe(final);
    expect(calls).toBe(5);
    expect(reads).toBe(6);
    expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([]);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
      event: "deal_reply_pin_outcome", draftId: draft.id, pin: "deferred",
      reason: "provider_error:500:none", exhausted: true, attempts: 5,
    });
  } finally { log.mockRestore(); }
});

test.each(["web_identity_rate_limit", "rate_limited"])("a %s wait spends no try, even after five, and the pin lands once it lifts", async reason => {
  const world = await legacyPinWorld(), path = dealReplyPath(world.dataDir, world.draft.id);
  const record = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...record, pin: { status: "deferred", attemptedAt: world.clock.now, attempts: 5,
    reason, retryAt: world.clock.now + 1_800_000 } }));
  const draft = (await world.store.read()).drafts.find(value => value.id === world.draft.id)!;
  let calls = 0, lifted = false;
  const run = () => publishDealReply(draft, world.dataDir, {
    replyText: async () => { throw new Error("duplicate reply"); },
    post: async () => { throw new Error("duplicate receipt"); },
  }, () => world.clock.now, undefined, async () => ({
    pinnedToParent: async () => false,
    pinReplyToParent: async (): Promise<PinReplyResult> => {
      calls++;
      return lifted ? { status: "known_success" } : { status: "not_sent", reason, retryAt: world.clock.now + 60 * 60_000 };
    },
  }));
  const runtime = await resolveReviewRuntime(world.ports);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([]);
    for (let wait = 1; wait <= 3; wait++) {
      world.clock.now = JSON.parse(await readFile(path, "utf8")).pin.retryAt;
      expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([draft.id]);
      await run();
      expect(JSON.parse(await readFile(path, "utf8")).pin).toMatchObject({ status: "deferred", attempts: 5, reason,
        retryAt: world.clock.now + 60 * 60_000 });
    }
    lifted = true;
    world.clock.now = JSON.parse(await readFile(path, "utf8")).pin.retryAt;
    await run();
    expect(JSON.parse(await readFile(path, "utf8")).pin).toMatchObject({ status: "pinned", attempts: 5, observedAt: world.clock.now });
    expect(calls).toBe(4);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line))).filter(entry => entry.exhausted)).toEqual([]);
  } finally { log.mockRestore(); }
});

test.each(["missing", "throws", "unavailable"] as const)("exhausted readback reserves its hourly check when the client is %s", async mode => {
  const world = await legacyPinWorld(), path = dealReplyPath(world.dataDir, world.draft.id);
  const record = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...record, pin: { status: "deferred", attemptedAt: world.clock.now,
    attempts: 5, reason: "no_effect", retryAt: world.clock.now + 1_800_000 } }));
  const draft = (await world.store.read()).drafts.find(value => value.id === world.draft.id)!;
  let opens = 0;
  const run = () => publishDealReply(draft, world.dataDir, {
    replyText: async () => { throw new Error("duplicate reply"); },
    post: async () => { throw new Error("duplicate receipt"); },
  }, () => world.clock.now, undefined, async () => {
    opens++;
    expect(JSON.parse(await readFile(path, "utf8")).pin.lastCheckedAt).toBe(world.clock.now);
    if (mode === "throws") throw new Error("session unavailable");
    return mode === "missing" ? null : {
      pinnedToParent: async () => null,
      pinReplyToParent: async () => { throw new Error("exhausted mutation"); },
    };
  });
  await run();
  await run();
  expect(opens).toBe(1);
  expect(JSON.parse(await readFile(path, "utf8")).pin).toMatchObject({
    status: "deferred", attempts: 5, lastCheckedAt: world.clock.now,
  });
  expect(await dealReplyPinQueue(await resolveReviewRuntime(world.ports), world.clock.now)).toEqual([]);
});

test.each([true, false])("exhausted deferred pin reads nested %s without mutation and is checked at most hourly", async pinned => {
  const world = await legacyPinWorld(), path = dealReplyPath(world.dataDir, world.draft.id);
  const record = JSON.parse(await readFile(path, "utf8"));
  const exhausted = { status: "deferred", attemptedAt: world.clock.now, attempts: 5,
    reason: "provider_error:200:none:execution error", retryAt: world.clock.now + 2 * 3_600_000 };
  await writeFile(path, JSON.stringify({ ...record, pin: exhausted }));
  world.pinState.pinned = pinned;
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([world.draft.id]);
  expect(await recoverDealReplyPin(world.draft.id, world.ports))
    .toMatchObject({ status: "already_published", dealReply: "published" });
  expect(world.pinState.reads).toBe(1);
  expect(world.pins).toHaveLength(0);
  expect(JSON.parse(await readFile(path, "utf8")).pin).toMatchObject(pinned
    ? { status: "pinned", reason: "readback_pinned" } : { ...exhausted, lastCheckedAt: world.clock.now });
  expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([]);
  await executeApproved(world.draft.id, world.ports);
  expect(world.pinState.reads).toBe(1);
  world.clock.now += 3_600_000 - 1;
  expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([]);
  world.clock.now++;
  expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual(pinned ? [] : [world.draft.id]);
  if (!pinned) {
    await recoverDealReplyPin(world.draft.id, world.ports);
    expect(world.pinState.reads).toBe(2);
  }
  expect(world.pins).toHaveLength(0);
  expect(world.replies).toHaveLength(1);
});

test.each(["known_success", "known_refusal", "unknown", "not_sent", "no_effect", "already_pinned"] as const)(
  "legacy reasonless refusal receives one readback and a fresh classified attempt: %s", async status => {
    const world = await legacyPinWorld(), path = dealReplyPath(world.dataDir, world.draft.id);
    const record = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...record, pin: { status: "refused", attemptedAt: world.clock.now } }));
    const runtime = await resolveReviewRuntime(world.ports);
    expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([world.draft.id]);
    const draft = (await world.store.read()).drafts.find(value => value.id === world.draft.id)!;
    const events: string[] = [];
    const run = () => publishDealReply(draft, world.dataDir, {
      replyText: async () => { throw new Error("duplicate reply"); },
      post: async () => { throw new Error("duplicate receipt"); },
    }, () => world.clock.now, undefined, async () => ({
      pinnedToParent: async () => { events.push("read"); return status === "already_pinned"; },
      pinReplyToParent: async () => {
        events.push("pin");
        expect(JSON.parse(await readFile(path, "utf8")).pin.status).toBe("reserved");
        if (status === "known_refusal" || status === "not_sent" || status === "no_effect") return { status, reason: "test_reason" };
        return { status: status === "already_pinned" ? "known_success" : status };
      },
    }));
    expect(await run()).toBe("published");
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(saved.pin.status).toBe(status === "known_success" || status === "already_pinned" ? "pinned" :
      status === "known_refusal" ? "refused" : status === "unknown" ? "unknown" : "deferred");
    expect(saved.pin.reason).toBeString();
    expect(events[0]).toBe("read");
    await run();
    expect(events.filter(event => event === "pin")).toHaveLength(status === "already_pinned" ? 0 : 1);
    expect(await dealReplyPinQueue(runtime, world.clock.now)).toEqual([]);
    expect(world.replies).toHaveLength(1);
  });

test("legacy recheck exception becomes reasoned unknown and never mutates again", async () => {
  const world = await legacyPinWorld(), path = dealReplyPath(world.dataDir, world.draft.id);
  const record = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...record, pin: { status: "refused", attemptedAt: world.clock.now } }));
  const draft = (await world.store.read()).drafts.find(value => value.id === world.draft.id)!;
  let calls = 0;
  const run = () => publishDealReply(draft, world.dataDir, {
    replyText: async () => { throw new Error("duplicate"); }, post: async () => { throw new Error("duplicate"); },
  }, () => world.clock.now, undefined, async () => ({
    pinnedToParent: async () => false,
    pinReplyToParent: async () => { calls++; throw new Error("lost"); },
  }));
  await run(); await run();
  expect(calls).toBe(1);
  expect(JSON.parse(await readFile(path, "utf8")).pin).toMatchObject({ status: "unknown", reason: "pin_exception" });
});

test("worker start pins a handled published deal once with automatic publication grants off", async () => {
  const world = await legacyPinWorld(), commands: string[][] = [];
  let tick = () => {}, cancelled = false;
  const worker = await startApprovedDispatchWorker({ publish: world.ports, log() {},
    pinTick: fire => { tick = fire; return () => { cancelled = true; }; },
    spawn: argv => {
      commands.push([...argv]);
      expect(argv.at(-2)).toBe("pin-deal-reply");
      return { exited: recoverDealReplyPin(argv.at(-1)!, world.ports).then(() => 0) };
    } });
  try {
    await worker.idle();
    expect(commands).toHaveLength(1);
    expect(commands[0]!.slice(0, 4)).toEqual([process.execPath, "src/runtime/publish-queue-cli.ts", world.ports.paths.eunji.lockPath, "-"]);
    expect(world.pins).toHaveLength(1);
    tick(); await worker.idle();
    world.clock.now += 10 * 60_000;
    tick(); await worker.idle();
    expect(commands).toHaveLength(1);
    expect(world.replies).toHaveLength(1);
    expect(world.carousel.writes).toHaveLength(7);
  } finally { await worker.stop(); }
  expect(cancelled).toBe(true);
});

test.each(["pinned", "refused", "reserved", "unknown"] as const)("sweep excludes existing %s pin intent without mutation", async status => {
  const world = await legacyPinWorld(), path = dealReplyPath(world.dataDir, world.draft.id);
  const record = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...record, pin: { status, attemptedAt: world.clock.now,
    ...(status === "refused" ? { reason: "provider_refused" } : {}),
    ...(status === "pinned" ? { observedAt: world.clock.now } : {}) } }));
  expect(await dealReplyPinQueue(await resolveReviewRuntime(world.ports), world.clock.now)).toEqual([]);
  expect(await recoverDealReplyPin(world.draft.id, world.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(world.pins).toHaveLength(0);
  expect(JSON.parse(await readFile(path, "utf8")).pin.status).toBe(status);
  expect(world.replies).toHaveLength(1);
});

test.each(["SNS_GRAPH_RETRY_AT", "SNS_WEB_RETRY_AT", "SNS_DEAL_ENABLED", "SNS_WRITES_PAUSED_REASON"] as const)(
  "sweep recovery respects %s and retries only after ten minutes", async key => {
    const world = await legacyPinWorld(), commands: string[][] = [];
    const value = key.endsWith("RETRY_AT") ? String(world.clock.now + 600_000)
      : key === "SNS_DEAL_ENABLED" ? "false" : "meta_activity_restriction_2207051";
    await appendFile(world.envPath, `${key}=${value}\n`);
    let tick = () => {};
    const worker = await startApprovedDispatchWorker({ publish: world.ports, log() {},
      pinTick: fire => { tick = fire; return () => {}; },
      spawn: argv => {
        commands.push([...argv]);
        return { exited: recoverDealReplyPin(argv.at(-1)!, world.ports).then(() => 0) };
      } });
    try {
      await worker.idle();
      expect(commands).toHaveLength(1);
      expect(world.pins).toHaveLength(0);
      world.clock.now += 599_999;
      tick(); await worker.idle();
      expect(commands).toHaveLength(1);
      await appendFile(world.envPath, `${key}=${key === "SNS_DEAL_ENABLED" ? "true"
        : key.endsWith("RETRY_AT") ? String(world.clock.now - 1) : ""}\n`);
      world.clock.now += 1;
      tick(); await worker.idle();
      expect(commands).toHaveLength(2);
      expect(world.pins).toHaveLength(1);
      expect(world.replies).toHaveLength(1);
    } finally { await worker.stop(); }
  });

test("sweep ignores deals older than 72 hours", async () => {
  const world = await legacyPinWorld();
  world.clock.now += 72 * 3_600_000;
  expect(await dealReplyPinQueue(await resolveReviewRuntime(world.ports), world.clock.now)).toEqual([]);
  expect(await recoverDealReplyPin(world.draft.id, world.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(world.pins).toHaveLength(0);
});

test("sweep recovery requires the account lock, runtime binding and verified Graph identity", async () => {
  const world = await legacyPinWorld();
  await world.store.lock();
  try { expect(await recoverDealReplyPin(world.draft.id, world.ports)).toEqual({ status: "busy" }); }
  finally { await world.store.unlock(); }
  expect(await recoverDealReplyPin(world.draft.id, { ...world.ports,
    processEnv: { ...world.ports.processEnv, SNS_DATA_DIR: join(world.root, "wrong-account") } }))
    .toEqual({ status: "refused", reason: "runtime_mismatch" });
  expect(await recoverDealReplyPin(world.draft.id, { ...world.ports, fetch: async request =>
    new URL(request.url).pathname === "/v1.0/me"
      ? Response.json({ id: "3333333333", username: "another_account" }) : world.ports.fetch!(request) }))
    .toMatchObject({ status: "already_published", dealReply: "blocked" });
  expect(world.pins).toHaveLength(0);
  expect(world.replies).toHaveLength(1);
});

test("sweep orders by publication time and selects at most three confirmed replies", async () => {
  const world = await legacyPinWorld();
  await world.store.lock();
  try {
    for (const index of [1, 4, 2, 3]) {
      const id = `review-eunji-2026-11-15-${String(index).padStart(12, "0")}`;
      const at = new Date(world.clock.now - index * 3_600_000).toISOString();
      await world.store.save({ id, persona: "eunji", kind: "normal", normalTheme: "coupang-deal",
        createdAt: at, main: `historical deal ${index}`, reply: "", links: [], images: [], status: "published", publishedAt: at,
        dealCandidate: world.draft.dealCandidate! });
      await mkdir(join(world.dataDir, "deal-replies"), { recursive: true });
      await writeFile(dealReplyPath(world.dataDir, id), JSON.stringify({ status: "published" }));
    }
  } finally { await world.store.unlock(); }
  expect(await dealReplyPinQueue(await resolveReviewRuntime(world.ports), world.clock.now)).toEqual(
    [4, 3, 2].map(index => `review-eunji-2026-11-15-${String(index).padStart(12, "0")}`));
});

async function networkWorld(approved = true, lostReply = false, lostCarousel = false, missingTimestamp = false, restrictedReply = false,
  automatic = false, owner = false, selectedProducts?: Parameters<typeof dealWorld>[4]) {
  const world = await dealWorld(approved, automatic, owner, undefined, selectedProducts), carousel = carouselNetwork(world, lostCarousel);
  await appendFile(world.envPath, `SNS_WEB_SESSION_PATH=${join(world.root, "web-session.json")}\n`);
  if (automatic) world.clock.now = EVENING; // Automatic deals dispatch from 20:00 KST.
  const replies: { text: string; parent: string }[] = [];
  let replyText = "";
  // Every request outside the Threads fixture (a scraped price page among them) fails the dispatch under test.
  const fetch = async (request: Request) => {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname.endsWith("/threads")) {
      const params = new URLSearchParams(await request.clone().text());
      if (params.has("reply_to_id")) {
        const reserved = JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8"));
        expect(reserved.status).toBe("reserved");
        expect(reserved.parentId).toBe(MEDIA_ID);
        replyText = params.get("text")!;
        replies.push({ text: replyText, parent: params.get("reply_to_id")! });
        expect(params.get("auto_publish_text")).toBe("true");
        if (restrictedReply) return Response.json({ error: { code: 10, error_subcode: 2207051 } }, { status: 400 });
        if (lostReply) throw new Error("synthetic connection reset after reply dispatch");
        return Response.json({ id: "99999999" });
      }
    }
    if (url.pathname === "/v1.0/99999999") return Response.json({ id: "99999999", username: ACCOUNT.username,
      text: replyText, is_reply: true, replied_to: { id: MEDIA_ID }, timestamp: missingTimestamp ? undefined : graphTimestamp(world.clock.now),
      permalink: `https://www.threads.com/@${ACCOUNT.username}/post/DEALREPLY` });
    return carousel.fetch(request);
  };
  return { ...world, carousel, replies, ports: { ...world.ports, publishTransport: "web-api" as const, fetch } };
}
test("a card-news carousel sends no Threads topic tag", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  expect(await executeApproved(world.draft.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch }))
    .toMatchObject({ status: "published" });
  expect(network.writes.filter(write => write.params.get("media_type") === "CAROUSEL")
    .map(write => write.params.getAll("topic_tag"))).toEqual([[]]);
});
test("deal carousel requires exact approval even when automatic news publication is enabled", async () => {
  const world = await networkWorld(false);
  expect(await executeApproved(world.draft.id, world.ports)).toEqual({ status: "refused", reason: "no_approval" });
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(automaticCardEligible(world.draft, (await resolveReviewRuntime(world.ports)).review, NOW)).toBe(false);
  expect(world.carousel.writes).toHaveLength(0);
  expect(world.replies).toHaveLength(0);
});
test("at 08:00 KST an owner deal requires its grant and bypasses window and card spacing after its sent preview", async () => {
  const world = await networkWorld(false, false, false, false, false, false, true);
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([]);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  const at = new Date(world.clock.now - 60_000).toISOString();
  await world.store.lock();
  try {
    await world.store.save({ id: "recent-card", createdAt: at, kind: "normal", persona: "eunji", normalTheme: "card-news",
      main: "recent card", reply: "", links: [], images: [], status: "published", publishedAt: at });
  } finally { await world.store.unlock(); }
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([world.draft.id]);
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  const saved = (await world.store.read()).drafts.find(draft => draft.id === world.draft.id)!;
  expect(cardAutoPublishOf(saved)).toMatchObject({ grant: "SNS_DEAL_AUTO_PUBLISH", requestId: "deal-owner-2026-11-16-1" });
  expect(saved.ownerReview).toEqual(world.draft.ownerReview);
  expect(saved.ownerReview!.approval).toBeUndefined();
  expect(saved.ownerApprovalHash).toBeUndefined();
  expect(ownerReviewValid(saved)).toBe(true);
  expect(saved.main.startsWith("광고 · 상품 123 10000원")).toBe(true);
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "already_published" });
  expect(world.carousel.writes).toHaveLength(7);
});
test.each(["published", "publishing"] as const)("an owner deal keeps the 3/day daily cap when today has 3 deals ending with %s", async status => {
  const world = await networkWorld(false, false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  const at = new Date(world.clock.now - 3_600_000).toISOString();
  await world.store.lock();
  try {
    for (const index of [1, 2]) {
      const priorAt = new Date(world.clock.now - (index + 1) * 3_600_000).toISOString();
      await world.store.save({ id: `prior-deal-${index}`, createdAt: priorAt, kind: "normal", persona: "eunji",
        normalTheme: "coupang-deal", main: `prior deal ${index}`, reply: "", links: [], images: [], status: "published",
        mainAttemptedAt: priorAt, publishedAt: priorAt, dealCandidate: world.draft.dealCandidate! });
    }
  } finally { await world.store.unlock(); }
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([world.draft.id]);
  await world.store.lock();
  try {
    await world.store.save({ id: "prior-deal", createdAt: at, kind: "normal", persona: "eunji", normalTheme: "coupang-deal",
      main: "prior deal", reply: "", links: [], images: [], status, mainAttemptedAt: at,
      dealCandidate: world.draft.dealCandidate!,
      ...(status === "published" ? { publishedAt: at } : {}) });
  } finally { await world.store.unlock(); }
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([]);
  expect(world.carousel.writes).toHaveLength(0);
});
test("an owner deal publishes the same day after one of today's 3 published deals is recorded as owner-deleted", async () => {
  const world = await networkWorld(false, false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\nSNS_REVIEW_OWNER_ID=555\n");
  const attempted = world.clock.now - 3 * 3_600_000, at = new Date(attempted).toISOString();
  await world.store.lock();
  try {
    for (const index of [1, 2]) {
      const priorAt = new Date(attempted - index * 3_600_000).toISOString();
      await world.store.save({ id: `prior-deal-${index}`, createdAt: priorAt, kind: "normal", persona: "eunji",
        normalTheme: "coupang-deal", main: `prior deal ${index}`, reply: "", links: [], images: [], status: "published",
        mainAttemptedAt: priorAt, publishedAt: priorAt, mainId: `800000001${index}`, dealCandidate: world.draft.dealCandidate! });
    }
    await world.store.save({ id: "deleted-deal", createdAt: at, kind: "normal", persona: "eunji", normalTheme: "coupang-deal",
      main: "deleted deal", reply: "", links: [], images: [], status: "published", publishChannel: "graph", mainAttemptedAt: at,
      publishedAt: at, mainId: "8000000009", dealCandidate: world.draft.dealCandidate!,
      graphDispatch: { version: 1, source: "graph-container", imageSha256: "b".repeat(64), appUserId: ACCOUNT.id, attemptedAt: attempted,
        containerId: "7000000009", mediaId: "8000000009" } });
  } finally { await world.store.unlock(); }
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  const reads: string[] = [];
  expect(await runPublicationAbsence(["record-deleted", "--draft", "deleted-deal", "--owner-user", "555", "--owner-text", "오늘 다시 올려야지 ..",
    "--owner-at", new Date(world.clock.now).toISOString(), "--execute"], { dataDir: world.dataDir, now: () => world.clock.now,
    environment: async () => ({ THREADS_USER_ID: ACCOUNT.id, SNS_REVIEW_OWNER_ID: "555" }),
    ownPosts: async () => { throw new Error("unused"); }, publicPage: async () => { throw new Error("unused"); },
    graphObject: async (_env, id) => { reads.push(id); return "not_found"; } })).toMatchObject({ code: 0, value: { status: "recorded" } });
  expect(reads).toEqual(["8000000009"]);
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  expect(await executeGraphAutomaticCard("deleted-deal", world.ports)).not.toMatchObject({ status: "published" });
  expect(world.carousel.writes).toHaveLength(7);
});
test("owner rejection blocks an immediate deal", async () => {
  const world = await networkWorld(false, false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  const runtime = await resolveReviewRuntime(world.ports);
  await world.store.lock();
  try {
    expect(await recordButtonDecision({ update_id: 778, callback_query: { id: "owner-deal-reject", from: { id: 555 },
      data: callbackData("reject", world.draft.id, world.draft.ownerReview!.contentHash),
      message: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } } },
    { persona: "eunji", runtime: runtime.review, store: world.store, now: () => world.clock.now })).toMatchObject({ status: "rejected" });
  } finally { await world.store.unlock(); }
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("refused");
  expect(world.carousel.writes).toHaveLength(0);
});
test("an unresolved owner deal never repeats its carousel or affiliate reply", async () => {
  const world = await networkWorld(false, false, true, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("uncertain");
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("unresolved");
  expect(world.carousel.writes).toHaveLength(7);
  expect(world.replies).toHaveLength(0);
});
test("automatic deal recovery retains the independent uncertain affiliate reply reservation", async () => {
  const world = await networkWorld(false, true, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "uncertain" });
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports))
    .toMatchObject({ status: "already_published", dealReply: "uncertain" });
  expect(world.replies).toHaveLength(1);
  expect(world.carousel.writes).toHaveLength(7);
});
test("exact carousel receipt precedes one reserved verified first-comment reply", async () => {
  const world = await networkWorld();
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  expect(world.carousel.writes).toHaveLength(7);
  expect(world.replies).toHaveLength(1);
  expect(world.replies[0]!.parent).toBe(MEDIA_ID);
  expect(world.replies[0]!.text.match(/https:\/\/link.coupang.com/g)).toHaveLength(3);
  expect(world.replies[0]!.text.split("\n")[0]).toBe(DEAL_DISCLOSURE);
  // Readable pinned list: blank line after the disclosure, one guidance line and a blank line, then `N. <short name> · <price>원`, its link, a blank line between products.
  const replyLines = world.replies[0]!.text.split("\n");
  const products = world.draft.dealCandidate!.products;
  const badge = (p: (typeof products)[number]) => {
    const pct = p.priceHistory ? Math.round((p.priceHistory.average - p.salePrice) * 100 / p.priceHistory.average) : 0;
    return pct > 0 ? ` (-${pct}%)` : "";
  };
  expect(replyLines[1]).toBe("");
  expect(replyLines[2]).not.toBe("");
  expect(replyLines.slice(3)).toEqual(products.flatMap((product, index) => ["",
    `${index + 1}. ${product.name.split(",")[0]!.trim()} · ${product.salePrice}원${badge(product)}`, product.affiliateUrl]));
  expect(disclosureFirst(world.replies[0]!.text)).toBe(true);
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8"))).toMatchObject({
    status: "published", id: "99999999", parentId: MEDIA_ID,
  });
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "already_published", dealReply: "published" });
  expect(world.carousel.writes).toHaveLength(7);
  expect(world.replies).toHaveLength(1);
});
test("an uncertain first comment is reserved forever and is never repeated", async () => {
  const world = await networkWorld(true, true);
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "uncertain" });
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "already_published", dealReply: "uncertain" });
  expect(world.replies).toHaveLength(1);
  expect(JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8"))).toMatchObject({ status: "reserved" });
});
test("a reply without a canonical timestamp is uncertain and read-only recovery never resubmits", async () => {
  const world = await networkWorld(true, false, false, true);
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "uncertain" });
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "already_published", dealReply: "uncertain" });
  expect(world.replies).toHaveLength(1);
});
test("a first-comment provider restriction retains the existing Graph hold without repeating the reply", async () => {
  const world = await networkWorld(true, false, false, false, true);
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "uncertain" });
  expect((await world.ports.environment(world.envPath))["SNS_WRITES_PAUSED_REASON"]).toBe("meta_activity_restriction_2207051");
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "already_published", dealReply: "blocked" });
  expect(world.replies).toHaveLength(1);
});
test("a lost carousel receipt never authorizes the affiliate comment or a carousel retry", async () => {
  const world = await networkWorld(true, false, true);
  expect((await executeApproved(world.draft.id, world.ports)).status).toBe("uncertain");
  expect((await executeApproved(world.draft.id, world.ports)).status).toBe("unresolved");
  expect(world.replies).toHaveLength(0);
  expect(world.carousel.writes).toHaveLength(7);
});
test("an owner-approved deal publishes at once, outside the automatic deal window", async () => {
  const world = await networkWorld(), runtime = await resolveReviewRuntime(world.ports);
  expect(cardAdmission(runtime, world.draft, Date.parse("2026-11-15T16:59:00+09:00"))).toBeNull();
  expect(cardAdmission(runtime, world.draft, Date.parse("2026-11-15T17:00:00+09:00"))).toBeNull();
  expect(cardAdmission(runtime, world.draft, Date.parse("2026-11-16T00:59:00+09:00"))).toBeNull();
  expect(cardAdmission(runtime, world.draft, Date.parse("2026-11-16T01:00:00+09:00"))).toMatchObject({ status: "refused" });
});
test("deal publication cap is three and independent in both directions", async () => {
  const world = await networkWorld(), draft = world.draft;
  const deals = [1, 2, 3].map(number => ({ ...draft, id: `deal-${number}`, mainAttemptedAt: new Date(NOW).toISOString() }));
  const news = { ...draft, id: "news", normalTheme: "card-news", dealCandidate: undefined };
  const original = { ...draft, id: "original", normalTheme: "ordinary", dealCandidate: undefined };
  const snapshot = (drafts: typeof draft[]) => ({ drafts, protectedMains: [] });
  expect(dailyPostGate(snapshot(deals.slice(0, 1)), NOW, { draft, candidates: 5 })).toBeNull();
  expect(dailyPostGate(snapshot(deals.slice(0, 2)), NOW, { draft, candidates: 5 })).toBeNull();
  expect(dailyPostGate(snapshot(deals), NOW, { draft, candidates: 5 })).toBe("daily_cap_reached");
  const twoCards = [1, 2].map(number => ({ ...news, id: `news-${number}`, mainAttemptedAt: new Date(NOW).toISOString() }));
  expect(dailyPostGate(snapshot([...deals, ...twoCards]), NOW, { draft: news, candidates: 3 })).toBeNull();
  expect(dailyPostGate(snapshot([...deals, ...twoCards, { ...news, mainAttemptedAt: new Date(NOW).toISOString() }]), NOW,
    { draft: news, candidates: 3 })).toBe("daily_cap_reached");
  expect(dailyPostGate(snapshot(deals), NOW)).toBeNull();
  expect(cardGenerationGate(deals, NOW, 1)).toBeNull();
  expect(dailyPostGate(snapshot([{ ...news, mainAttemptedAt: new Date(NOW).toISOString() },
    { ...original, mainAttemptedAt: new Date(NOW).toISOString() }]), NOW, { draft, candidates: 1 })).toBeNull();
});
test("any text with a Partners short link must start with the disclosure sentence", () => {
  const link = "https://link.coupang.com/a/abc";
  expect(disclosureFirst(`${DEAL_DISCLOSURE}\n1. 상품\n${link}`)).toBe(true);
  expect(disclosureFirst(`\n${DEAL_DISCLOSURE}\n${link}`)).toBe(true);
  expect(disclosureFirst(`1. 상품\n${link}\n${DEAL_DISCLOSURE}`)).toBe(false);
  expect(disclosureFirst(link)).toBe(false);
  expect(disclosureFirst("링크 없는 글")).toBe(true);
  // The short label is a caption form only: the pinned reply still needs the full sentence.
  expect(disclosureFirst(`광고 · 오늘자 쿠팡 핫딜 떴어.\n${link}`)).toBe(false);
});
test("a caption with a Partners link opens with the 광고 label as its own word or the full sentence", () => {
  const link = "https://link.coupang.com/a/abc";
  expect(captionDisclosureFirst(`광고 · 오늘자 쿠팡 핫딜 떴어. 상품 평균보다 23% 싸.\n${link}`)).toBe(true);
  expect(captionDisclosureFirst(`\n 광고\n${link}`)).toBe(true);
  // Captions saved before 2026-11-26 open with the sentence and keep their bytes.
  expect(captionDisclosureFirst(`${DEAL_DISCLOSURE}\n${link}`)).toBe(true);
  expect(captionDisclosureFirst(`오늘자 쿠팡 핫딜 떴어.\n${link}`)).toBe(false);
  expect(captionDisclosureFirst(`광고주 추천 핫딜\n${link}`)).toBe(false);
  expect(captionDisclosureFirst(`오늘자 핫딜\n광고\n${link}`)).toBe(false);
  expect(captionDisclosureFirst("오늘자 핫딜 링크 없음")).toBe(true);
});
test("approved affiliate-link and product evidence cannot be edited in place", async () => {
  const world = await networkWorld(), draft = world.draft;
  expect(reviewTransitionAllowed(draft, { ...draft, dealCandidate: { ...draft.dealCandidate!,
    products: draft.dealCandidate!.products.map(product => ({ ...product, affiliateUrl: "https://link.coupang.com/a/changed" })) } })).toBe(false);
});

test("only the publisher file grants automatic deals and ambient values may only disable", () => {
  expect(dealAutoPublishEnabled({}, { SNS_DEAL_AUTO_PUBLISH: "true" })).toBe(false);
  expect(dealAutoPublishEnabled({ SNS_CARD_AUTO_PUBLISH: "true" }, {})).toBe(false);
  expect(dealAutoPublishEnabled({ SNS_DEAL_AUTO_PUBLISH: "true" }, {})).toBe(true);
  for (const value of ["false", "", "TRUE"])
    expect(dealAutoPublishEnabled({ SNS_DEAL_AUTO_PUBLISH: "true" }, { SNS_DEAL_AUTO_PUBLISH: value })).toBe(false);
});
test("a previewed daily deal publishes without approval only under its own grant", async () => {
  const world = await networkWorld(false, false, false, false, false, true);
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await automaticCardQueue(runtime, world.ports.processEnv, NOW)).toEqual([]);
  expect(await executeGraphAutomaticCard(world.draft.id, { ...world.ports,
    processEnv: { ...world.ports.processEnv, SNS_DEAL_AUTO_PUBLISH: "true" } }))
    .toEqual({ status: "refused", reason: "not_pending" });
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\nSNS_CARD_AUTO_PUBLISH=false\n");
  expect(await executeGraphAutomaticCard(world.draft.id, { ...world.ports,
    processEnv: { ...world.ports.processEnv, SNS_DEAL_AUTO_PUBLISH: "false" } }))
    .toEqual({ status: "refused", reason: "not_pending" });
  expect(world.carousel.writes).toHaveLength(0);
  // Owner 2026-11-19: the automatic deal is not dispatched before 20:00 KST, even inside the 17:00-01:00 window.
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, NOW)).toEqual([]);
  world.clock.now = EVENING - 60_000;
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual({ status: "wait", retryAt: EVENING });
  expect(cardAutoPublishOf((await world.store.read()).drafts[0]!)).toBeUndefined();
  world.clock.now = EVENING;
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, EVENING)).toEqual([world.draft.id]);
  expect(await executeApproved(world.draft.id, world.ports)).toEqual({ status: "refused", reason: "no_approval" });
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  expect(world.carousel.writes.filter(write => write.params.get("media_type") === "CAROUSEL")
    .map(write => write.params.getAll("topic_tag"))).toEqual([["핫딜"]]);
  expect(world.carousel.writes.filter(write => write.params.get("is_carousel_item") === "true")
    .map(write => write.params.has("topic_tag"))).toEqual(world.slides.map(() => false));
  const saved = (await world.store.read()).drafts[0]!;
  expect(cardAutoPublishOf(saved)).toMatchObject({ grant: "SNS_DEAL_AUTO_PUBLISH", requestId: "deal-auto-2026-11-15" });
  expect(saved.ownerReview).toEqual(world.draft.ownerReview);
  expect(saved.ownerApprovalHash).toBeUndefined();
  const replyState = JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8"));
  expect(replyState.autoPublish).toEqual(cardAutoPublishOf(saved));
  expect(replyState.approvalHash).toBeUndefined();
  expect(ownerReviewValid(saved)).toBe(true);
  expect(ownerReviewValid({ ...saved, autoPublish: { ...cardAutoPublishOf(saved), grant: "SNS_CARD_AUTO_PUBLISH" } })).toBe(false);
  expect(reviewTransitionAllowed(saved, { ...saved, autoPublish: undefined } as typeof saved)).toBe(false);
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "already_published" });
  expect(world.carousel.writes).toHaveLength(7);
  expect(world.replies).toHaveLength(1);
});
test.each([false, true])("owner rejection wins for automatic deals, including a saved grant: %s", async granted => {
  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  if (granted) {
    await appendFile(world.envPath, "SNS_WRITES_PAUSED_REASON=owner_pause\n");
    expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("paused");
  }
  const runtime = await resolveReviewRuntime(world.ports);
  await world.store.lock();
  try {
    expect(await recordButtonDecision({ update_id: 777, callback_query: { id: "deal-reject", from: { id: 555 },
      data: callbackData("reject", world.draft.id, world.draft.ownerReview!.contentHash),
      message: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } } },
    { persona: "eunji", runtime: runtime.review, store: world.store, now: () => NOW })).toMatchObject({ status: "rejected" });
  } finally { await world.store.unlock(); }
  expect(await automaticCardQueue(runtime, world.ports.processEnv, NOW)).toEqual([]);
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("refused");
  expect(world.carousel.writes).toHaveLength(0);
  expect(world.replies).toHaveLength(0);
});
test("an unresolved automatic deal reserves its slot and never repeats carousel or affiliate writes", async () => {
  const world = await networkWorld(false, false, true, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("uncertain");
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("unresolved");
  expect(dailyPostGate(await world.store.read(), world.clock.now, { draft: world.draft, candidates: 3 })).toBeNull();
  const withThree = { ...await world.store.read(), drafts: [...(await world.store.read()).drafts,
    ...[1, 2].map(n => ({ ...world.draft, id: `extra-deal-${n}`, mainAttemptedAt: new Date(world.clock.now).toISOString() }))] };
  expect(dailyPostGate(withThree, world.clock.now, { draft: world.draft, candidates: 3 })).toBe("daily_cap_reached");
  expect(world.carousel.writes).toHaveLength(7);
  expect(world.replies).toHaveLength(0);
});

test("automatic deals use the 12:00-01:00 KST window, enforce 12:00/16:00/20:00 slot waits, 1h dealDealSpacing and 3/day cap", async () => {
  expect(dealPostingWindow(Date.parse("2026-11-15T11:59:59+09:00"))).toBeNull();
  expect(dealPostingWindow(Date.parse("2026-11-15T12:00:00+09:00"))).toEqual({
    start: Date.parse("2026-11-15T12:00:00+09:00"), end: Date.parse("2026-11-16T01:00:00+09:00") });
  expect(dealPostingWindow(Date.parse("2026-11-16T00:59:59+09:00"))).not.toBeNull();
  expect(dealPostingWindow(Date.parse("2026-11-16T01:00:00+09:00"))).toBeNull();

  expect(DEAL_AUTO_SLOTS).toEqual([
    { slot: 1, collectHour: 11, publishHour: 12 },
    { slot: 3, collectHour: 19, publishHour: 20 },
  ]);
  expect(activeDealSlot(Date.parse("2026-11-15T10:59:59+09:00"))).toBeNull();
  expect(activeDealSlot(Date.parse("2026-11-15T11:00:00+09:00"))?.slot).toBe(1);
  expect(activeDealSlot(Date.parse("2026-11-15T15:30:00+09:00"))?.slot).toBe(1);
  expect(activeDealSlot(Date.parse("2026-11-15T19:00:00+09:00"))?.slot).toBe(3);
  expect(dealSlotPublishHour("deal-auto-2026-11-15-s1")).toBe(12);
  expect(dealSlotPublishHour("deal-auto-2026-11-15-s2")).toBe(16);
  expect(dealSlotPublishHour("deal-auto-2026-11-15-s3")).toBe(20);
  expect(dealSlotPublishHour("deal-auto-2026-11-15")).toBe(20);
  expect(dealSlotCheckAt("deal-auto-2026-11-15-s2", "2026-11-15")).toBe(Date.parse("2026-11-15T15:50:00+09:00"));

  expect(dealSlotPublishWait("deal-auto-2026-11-15-s1", Date.parse("2026-11-15T11:59:00+09:00")))
    .toBe(Date.parse("2026-11-15T12:00:00+09:00"));
  expect(dealSlotPublishWait("deal-auto-2026-11-15-s1", Date.parse("2026-11-15T12:00:00+09:00"))).toBeNull();
  expect(dealSlotPublishWait("deal-auto-2026-11-15-s2", Date.parse("2026-11-15T15:59:00+09:00")))
    .toBe(Date.parse("2026-11-15T16:00:00+09:00"));
  expect(dealSlotPublishWait("deal-auto-2026-11-15-s2", Date.parse("2026-11-15T16:00:00+09:00"))).toBeNull();
  expect(dealSlotPublishWait("deal-auto-2026-11-15-s3", Date.parse("2026-11-15T19:59:00+09:00")))
    .toBe(Date.parse("2026-11-15T20:00:00+09:00"));
  expect(dealSlotPublishWait("deal-auto-2026-11-15", Date.parse("2026-11-15T19:59:00+09:00")))
    .toBe(Date.parse("2026-11-15T20:00:00+09:00"));

  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  const priorAt = Date.parse("2026-11-15T19:30:00+09:00");
  const slot1 = { ...world.draft, id: "slot-1", createdAt: new Date(priorAt - 60_000).toISOString(), status: "published" as const,
    mainAttemptedAt: new Date(priorAt).toISOString(), publishedAt: new Date(priorAt).toISOString(),
    dealCandidate: { ...world.draft.dealCandidate!, requestId: "deal-auto-2026-11-15-s1" } };
  const slot2 = { ...world.draft, id: "slot-2", createdAt: new Date(Date.parse("2026-11-15T16:00:00+09:00")).toISOString(),
    status: "draft" as const, mainAttemptedAt: undefined, publishedAt: undefined,
    dealCandidate: { ...world.draft.dealCandidate!, requestId: "deal-auto-2026-11-15-s2" } };
  expect(dealDealSpacing([slot1], slot2, Date.parse("2026-11-15T20:00:00+09:00"), {})).toBe(priorAt + 3_600_000);
  expect(dealDealSpacing([slot1], slot2, Date.parse("2026-11-15T20:30:00+09:00"), {})).toBeNull();
  const ownerSlot = { ...slot2, id: "owner-deal",
    dealCandidate: { ...world.draft.dealCandidate!, requestId: "deal-owner-2026-11-15-1" } };
  expect(dealDealSpacing([slot1], ownerSlot, Date.parse("2026-11-15T19:45:00+09:00"), {})).toBeNull();

  // With two earlier slots published at 12:00 and 16:00, the 3rd automatic slot publishes at 20:00 (after spacing).
  const noon = new Date("2026-11-15T12:00:00+09:00").toISOString();
  const fourPm = new Date("2026-11-15T16:00:00+09:00").toISOString();
  await world.store.lock();
  try {
    await world.store.save({ id: "slot-1-published", createdAt: noon, kind: "normal", persona: "eunji",
      normalTheme: "coupang-deal", main: "slot 1 published", reply: "", links: [], images: [], status: "published",
      mainAttemptedAt: noon, publishedAt: noon, dealCandidate: slot1.dealCandidate });
    await world.store.save({ id: "slot-2-published", createdAt: fourPm, kind: "normal", persona: "eunji",
      normalTheme: "coupang-deal", main: "slot 2 published", reply: "", links: [], images: [], status: "published",
      mainAttemptedAt: fourPm, publishedAt: fourPm, dealCandidate: slot2.dealCandidate });
  } finally { await world.store.unlock(); }
  world.clock.now = Date.parse("2026-11-15T19:59:00+09:00");
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([]);
  world.clock.now = EVENING;
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([world.draft.id]);
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
});
test.each(["rise", "drop", "lost option", "unavailable"])("a late %s after the initial check prevents public dispatch and replay", async change => {
  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  const fetch = async (request: Request) => {
    const response = await world.ports.fetch(request);
    if (request.method === "GET" && new URL(request.url).pathname === "/v1.0/7000000006") {
      if (change === "lost option") world.coupangConfirm.missingItem = true;
      else if (change === "unavailable") world.coupangConfirm.unavailable = true;
      else world.coupangConfirm.delta = change === "rise" ? 1 : -1;
    }
    return response;
  };
  expect(await executeGraphAutomaticCard(world.draft.id, { ...world.ports, fetch })).toMatchObject({
    status: "blocked", reason: change === "unavailable" ? "deal_price_unverified" : "deal_price_changed" });
  const record = JSON.parse(await readFile(world.coupangCheckPath, "utf8"));
  expect(record.finalRequest).toMatch(/^[a-f0-9]{32}$/u);
  expect(record.result).toBe(change === "unavailable" ? "unavailable" : "changed");
  expect(world.carousel.writes.filter(w => w.path.endsWith("/threads_publish"))).toHaveLength(0);
  expect(world.replies).toHaveLength(0);
  const writes = world.carousel.writes.length;
  const saved = (await world.store.read()).drafts.find(d => d.id === world.draft.id)!;
  expect(saved.graphDispatch?.refusal).toBe("graph_admission_changed");
  await executeGraphAutomaticCard(world.draft.id, { ...world.ports, fetch });
  expect(world.carousel.writes).toHaveLength(writes);
});

test("revoking the deal grant during preparation refuses the final publish without replay", async () => {
  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  const fetch = async (request: Request) => {
    const response = await world.ports.fetch(request);
    if (request.method === "GET" && new URL(request.url).pathname === "/v1.0/7000000006")
      await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=false\n");
    return response;
  };
  expect(await executeGraphAutomaticCard(world.draft.id, { ...world.ports, fetch }))
    .toMatchObject({ status: "refused", reason: "graph_admission_changed" });
  expect(world.carousel.writes.filter(write => write.path.endsWith("/threads_publish"))).toHaveLength(0);
  expect((await world.store.read()).drafts[0]!.mainAttemptedAt).toBeDefined();
});
test("revoking the deal grant after carousel publication blocks its separate affiliate reply", async () => {
  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  const fetch = async (request: Request) => {
    const response = await world.ports.fetch(request);
    if (request.method === "POST" && new URL(request.url).pathname.endsWith("/threads_publish"))
      await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=false\n");
    return response;
  };
  expect(await executeGraphAutomaticCard(world.draft.id, { ...world.ports, fetch }))
    .toMatchObject({ status: "published", dealReply: "blocked" });
  expect(world.replies).toHaveLength(0);
});
test("deal/card spacing is one hour in both directions and counts unresolved attempts", async () => {
  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  const card = { id: "previous-card", createdAt: new Date(NOW).toISOString(), kind: "normal" as const,
    persona: "eunji" as const, normalTheme: "card-news", main: "previous card", reply: "", links: [], images: [],
    status: "published" as const, publishedAt: new Date(EVENING - 1_800_000).toISOString() };
  expect(dealCardSpacing([card], world.draft, EVENING + 1_800_000 - 1)).toBe(EVENING + 1_800_000);
  expect(dealCardSpacing([card], world.draft, EVENING + 1_800_000)).toBeNull();
  expect(dealCardSpacing([{ ...world.draft, mainAttemptedAt: new Date(NOW).toISOString() }], card, NOW)).toBe(NOW + 3_600_000);
  await world.store.lock();
  try { await world.store.save(card); } finally { await world.store.unlock(); }
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual({ status: "wait", retryAt: EVENING + 1_800_000 });
  expect(world.carousel.writes).toHaveLength(0);
  world.clock.now += 3_600_000;
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("published");
});
test("the watcher ticks for the deal grant alone and projects each grant independently", async () => {
  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\nSNS_CARD_AUTO_PUBLISH=false\n");
  world.clock.now = Date.parse("2026-11-15T16:59:00+09:00");
  let tick = () => {};
  const commands: readonly string[][] = [];
  const worker = await startApprovedDispatchWorker({ publish: world.ports, log() {},
    cardTick: fire => { tick = fire; return () => {}; },
    spawn: argv => {
      (commands as string[][]).push([...argv]);
      return { exited: executeGraphAutomaticCard(argv.at(-1)!, world.ports).then(result => result.status === "published" ? 0 : 1) };
    } });
  try {
    await worker.idle();
    expect(commands).toHaveLength(0);
    expect(await automaticCardPreviewEnabled(world.dataDir, ACCOUNT)).toBe(false);
    expect(await automaticCardPreviewEnabled(world.dataDir, ACCOUNT, "deal")).toBe(true);
    world.clock.now = EVENING - 60_000;
    tick();
    await worker.idle();
    expect(commands).toHaveLength(0);
    world.clock.now = EVENING;
    tick();
    await worker.idle();
    expect(commands).toHaveLength(1);
    expect(commands[0]!.slice(0, 4)).toEqual([process.execPath, "src/runtime/publish-queue-cli.ts", world.ports.paths.eunji.lockPath, "deal-publish"]);
    expect(commands[0]!.at(-2)).toBe("auto");
    expect((await world.store.read()).drafts[0]!.status).toBe("published");
  } finally { await worker.stop(); }
});

test("an automatic deal from a previous day's batch is not dispatched", async () => {
  const world = await dealWorld(false, true, false, EVENING), review = (await resolveReviewRuntime({ ...world.ports, publishTransport: "graph" })).review;
  expect(automaticDealEligible(world.draft, review, EVENING)).toBe(true);
  const carried = { ...world.draft, dealCandidate: { ...world.draft.dealCandidate!,
    observedAt: new Date(Date.parse("2026-11-14T20:00:00+09:00")).toISOString() } };
  expect(automaticDealEligible(carried, review, EVENING)).toBe(false);
});

test("SNS_DEAL_PUBLISH_NOW for today sends the automatic deal before 20:00 and inside card spacing", async () => {
  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  world.clock.now = Date.parse("2026-11-15T18:40:00+09:00");
  const at = new Date(world.clock.now - 10 * 60_000).toISOString();
  await world.store.lock();
  try {
    await world.store.save({ id: "recent-card", createdAt: at, kind: "normal", persona: "eunji", normalTheme: "card-news",
      main: "recent card", reply: "", links: [], images: [], status: "published", publishedAt: at });
  } finally { await world.store.unlock(); }
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([]);
  expect(dealImmediate(world.draft, { SNS_DEAL_PUBLISH_NOW: "2026-11-14" }, world.clock.now)).toBe(false);
  expect(dealImmediate(world.draft, { SNS_DEAL_PUBLISH_NOW: "2026-11-15" }, world.clock.now)).toBe(true);
  await appendFile(world.envPath, "SNS_DEAL_PUBLISH_NOW=2026-11-15\n");
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([world.draft.id]);
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  expect(cardAutoPublishOf((await world.store.read()).drafts.find(draft => draft.id === world.draft.id)!))
    .toMatchObject({ grant: "SNS_DEAL_AUTO_PUBLISH", requestId: "deal-auto-2026-11-15" });
});

test("a deal dispatches on its passing Coupang check alone, reads no price page and keeps its bytes", async () => {
  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
  const saved = (await world.store.read()).drafts[0]!;
  expect(saved.main).toBe(world.draft.main);
  expect(saved.dealCandidate).toEqual(world.draft.dealCandidate);
  expect(saved.ownerReview).toEqual(world.draft.ownerReview);
  expect(saved.ownerApprovalHash).toBeUndefined();
});
// Dispatch rechecks before 2026-12-10 read Lowchart and stored their verdict; a stored change stays terminal.
test("a stored pre-2026-12-10 price recheck that confirmed a change still blocks for good and frees the day", async () => {
  const world = await networkWorld(false, false, false, false, false, true);
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  const record = (result: string, contentHash = world.draft.ownerReview!.contentHash) =>
    atomicDealJson(join(world.dataDir, "deal-price-checks", `${world.draft.id}.json`), { version: 1, draftId: world.draft.id,
      contentHash, at: new Date(world.clock.now - 3_600_000).toISOString(), result, reasons: result === "changed"
        ? ["123:above_average"] : [] });
  await record("changed");
  const blocked = { status: "blocked" as const, draftId: world.draft.id, reason: "deal_price_changed" as const };
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual(blocked);
  world.clock.now += 3_600_000;
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual(blocked);
  const snapshot = await world.store.read(), saved = snapshot.drafts[0]!;
  expect(saved.status).toBe("draft");
  expect(saved.mainAttemptedAt).toBeUndefined();
  expect(saved.main).toBe(world.draft.main);
  expect(saved.ownerReview).toEqual(world.draft.ownerReview);
  expect(world.carousel.writes).toHaveLength(0);
  expect(dailyPostGate(snapshot, world.clock.now, { draft: world.draft, candidates: 1 })).toBeNull();
  expect(dealGenerationGate(snapshot, world.clock.now)).toBe("deal_daily_generated");
  expect(dealGenerationGate(snapshot, world.clock.now, [], undefined, await dealPriceChangedIds(world.dataDir))).toBeNull();
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([]);
  // A stored pass or wait is history only: the fresh Coupang check alone decides.
  for (const result of ["passed", "unavailable"]) {
    const other = await networkWorld(false, false, false, false, false, true);
    await appendFile(other.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
    await atomicDealJson(join(other.dataDir, "deal-price-checks", `${other.draft.id}.json`), { version: 1, draftId: other.draft.id,
      contentHash: other.draft.ownerReview!.contentHash, at: new Date(other.clock.now - 60_000).toISOString(), result, reasons: [] });
    expect(await executeGraphAutomaticCard(other.draft.id, other.ports)).toMatchObject({ status: "published" });
  }
});
test("without a Coupang price check from the last ten minutes even an approved deal waits, unreserved and unsent", async () => {
  const world = await networkWorld(true);
  world.coupangConfirm.auto = false;
  await rm(world.coupangCheckPath, { force: true });
  expect(await executeApproved(world.draft.id, world.ports)).toEqual({ status: "wait", retryAt: world.clock.now + 120_000 });
  const snapshot = await world.store.read();
  expect(snapshot.drafts[0]!.mainAttemptedAt).toBeUndefined();
  expect(dailyPostGate(snapshot, world.clock.now, { draft: world.draft, candidates: 1 })).toBeNull();
  expect(world.carousel.writes).toHaveLength(0);
  expect(world.replies).toHaveLength(0);
  world.coupangConfirm.auto = true;
  world.clock.now += 120_000;
  expect(await executeApproved(world.draft.id, world.ports)).toMatchObject({ status: "published", dealReply: "published" });
});

test("deal carousels send context-matched topic_tag values (전자기기 / 자취템 / 핫딜)", async () => {
  // Living/household deal -> 자취템
  const livingWorld = await networkWorld(false, false, false, false, false, true, false,
    [product("123", { name: "코멧 3겹 화장지 30롤", categoryName: "생활용품" })]);
  await appendFile(livingWorld.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  expect(await executeGraphAutomaticCard(livingWorld.draft.id, livingWorld.ports)).toMatchObject({ status: "published" });
  expect(livingWorld.carousel.writes.filter(write => write.params.get("media_type") === "CAROUSEL")
    .map(write => write.params.getAll("topic_tag"))).toEqual([["자취템"]]);

  // Electronics deal -> 전자기기
  const elecWorld = await networkWorld(false, false, false, false, false, true, false,
    [product("456", { name: "로지텍 무선 마우스", categoryName: "가전디지털" })]);
  await appendFile(elecWorld.envPath, "SNS_DEAL_AUTO_PUBLISH=true\n");
  expect(await executeGraphAutomaticCard(elecWorld.draft.id, elecWorld.ports)).toMatchObject({ status: "published" });
  expect(elecWorld.carousel.writes.filter(write => write.params.get("media_type") === "CAROUSEL")
    .map(write => write.params.getAll("topic_tag"))).toEqual([["전자기기"]]);
});
