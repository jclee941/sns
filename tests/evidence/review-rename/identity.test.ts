import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { CARD_CANDIDATE_TICK_MS, cardPublicationDay } from "../../../src/content/card-news-policy";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, ownerReviewValid,
  reviewContentHash, settleReviewDelivery, validateReviewAuthorization } from "../../../src/review/review";
import { sameReviewAccount, type ReviewAccount, type ReviewRuntime } from "../../../src/review/review-types";
import { authorize, authorizeGraph } from "../../../src/review/review-publish";
import { automaticCardEligible } from "../../../src/review/card-auto-policy";
import { cardRequests, parseCardRequests } from "../../../src/review/card-news-requests";
import { dealRequests } from "../../../src/review/deal-requests";
import { recordNormalizedButtonDecision } from "../../../src/review/review-buttons";
import { runApprovedPublish } from "../../../src/review/approved-publish-cli";
import { openPersonaInputStore, recordSlackPersonaInput } from "../../../src/review/persona-input";
import { offerCandidate } from "../../../src/review/review-generate";
import { ACCOUNT, fakeTelegram, graphWorld } from "../approved-graph/fixture";

const BEFORE: ReviewAccount = { ...ACCOUNT, username: "old_demo_acct" };
const AFTER: ReviewAccount = { ...BEFORE, username: "demo_acct" };
const AT = "2026-11-15T12:00:00.000Z", NOW = Date.parse(AT);
const runtime = (account: ReviewAccount = AFTER): ReviewRuntime =>
  ({ account, ownerUserIds: ["555"], chatId: "-123", cardThreadId: 42 });
const OTHER_ACCOUNTS: readonly ReviewAccount[] = [
  { ...AFTER, id: "3333333333" },
  { ...AFTER, browserUserId: "3333333333" },
  { ...AFTER, namespace: "browser", id: AFTER.browserUserId },
];

function candidate(root: string, card = false): NormalDraft {
  const slides = card ? Array.from({ length: 5 }, (_, index) => ({
    path: join(root, `slide-${index}.png`), sha256: String(index + 1).repeat(64),
    mimeType: "image/png" as const, referenceSha256: [],
  })) : undefined;
  return createReviewCandidate({ persona: "eunji", main: "A stored candidate survives a renamed handle.",
    account: BEFORE, media: slides?.[0] ?? null, createdAt: AT, publicMediaRoot: join(root, "media"),
    ...(slides === undefined ? {} : { slides, normalTheme: "card-news" }) });
}

function offered(draft: NormalDraft, card = false): NormalDraft {
  return settleReviewDelivery(beginReviewDelivery(draft, {
    attemptId: "rename-preview", chatId: "-123", at: AT, ...(card ? { threadId: 42 } : {}),
  }), { state: "sent", at: AT, messageId: 99 });
}

test("shared identity ignores only the handle and retains namespace and both numeric IDs", () => {
  expect(sameReviewAccount(BEFORE, AFTER)).toBe(true);
  for (const account of OTHER_ACCOUNTS) expect(sameReviewAccount(BEFORE, account)).toBe(false);
  expect(sameReviewAccount({ namespace: "browser", id: "222", browserUserId: "222" },
    { namespace: "app", id: "222", browserUserId: "222" })).toBe(false);
});

test("persisted approval under handle A authorizes handle B without rewriting stored hashes", async () => {
  const world = await graphWorld(), draft = candidate(world.root);
  const sending = beginReviewDelivery(draft, { attemptId: "rename-preview", chatId: "-123", at: AT });
  const sent = settleReviewDelivery(sending, { state: "sent", at: AT, messageId: 99 });
  const approved = approveReviewCandidate(sent, { contentHash: sent.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "rename-owner", text: "publish", at: AT,
      userId: "555", chatId: "-123" } });
  expect(await world.store.lock()).toBe(true);
  try {
    await world.store.save(draft);
    await world.store.save(sending, draft);
    await world.store.save(sent, sending);
    await world.store.save(approved, sent);
  } finally { await world.store.unlock(); }
  const snapshot = await world.store.read(), saved = snapshot.drafts[0]!;
  const original = JSON.stringify(saved);
  expect(ownerReviewValid(saved)).toBe(true);
  expect(validateReviewAuthorization(saved, runtime()).status).toBe("approved");
  expect(authorize(snapshot, saved.id, runtime()).publication).toMatchObject({
    contentHash: approved.ownerReview!.contentHash, account: BEFORE,
    approvalHash: approved.ownerReview!.approval!.approvalHash,
  });
  expect(reviewContentHash({ persona: "eunji", main: saved.main, account: AFTER, imageSha256: null }))
    .not.toBe(saved.ownerReview!.contentHash);
  for (const account of OTHER_ACCOUNTS)
    expect(validateReviewAuthorization(saved, runtime(account))).toEqual({ status: "refused", reason: "account" });
  expect(JSON.stringify(saved)).toBe(original);
  expect(ownerReviewValid({ ...saved, ownerReview: { ...saved.ownerReview!, account: AFTER } })).toBe(false);
});

test("automatic card eligibility and saved grant authorization survive a handle rename", async () => {
  const world = await graphWorld(), sent = offered(candidate(world.root, true), true);
  const requestId = `card-auto-${cardPublicationDay(NOW)}-1`;
  const draft: NormalDraft = { ...sent, cardCandidate: { day: cardPublicationDay(NOW), number: 1, total: 5,
    tick: Math.floor(NOW / CARD_CANDIDATE_TICK_MS), requestId, articles: [] } };
  expect(automaticCardEligible(draft, runtime(), NOW)).toBe(true);
  const granted = { ...draft, autoPublish: { grant: "SNS_CARD_AUTO_PUBLISH" as const, at: AT,
    contentHash: draft.ownerReview!.contentHash, requestId } };
  expect(ownerReviewValid(granted)).toBe(true);
  const snapshot = { ...(await world.store.read()), drafts: [granted] };
  expect(authorizeGraph(snapshot, draft.id, runtime()).publication.account).toEqual(BEFORE);
  for (const account of OTHER_ACCOUNTS) {
    expect(automaticCardEligible(draft, runtime(account), NOW)).toBe(false);
    expect(() => authorizeGraph(snapshot, draft.id, runtime(account))).toThrow("account");
  }
});

test("old handle-bearing and new ID-only request files parse after renaming with unchanged requests", async () => {
  const world = await graphWorld(), queue = cardRequests(world.dataDir, runtime(BEFORE));
  const empty = await queue.read();
  expect(JSON.parse(empty.binding).account).toEqual({
    namespace: BEFORE.namespace, id: BEFORE.id, browserUserId: BEFORE.browserUserId,
  });
  const state = { ...empty, requests: [{ id: "card-1", requestedAt: AT, source: "text" as const,
    requesterId: "555", status: "claimed" as const, claimedAt: AT, reason: null }],
    control: { state: "sent" as const, messageId: 99 } };
  await queue.save(state);
  const renamed = cardRequests(world.dataDir, runtime()), current = await renamed.read();
  expect(current).toEqual(state);
  const legacy = { ...state, binding: JSON.stringify({ account: BEFORE, chatId: "-123", threadId: 42, owners: ["555"] }) };
  await writeFile(queue.path, JSON.stringify(legacy));
  expect(await renamed.read()).toEqual(legacy);
  expect(parseCardRequests(JSON.stringify(legacy), current.binding)).toEqual(legacy);
  await renamed.save({ ...legacy, requests: legacy.requests.map(request => ({ ...request, status: "done" as const })) });
  expect((await renamed.read()).requests[0]!.status).toBe("done");
  for (const account of OTHER_ACCOUNTS) {
    const binding = JSON.stringify({ ...JSON.parse(current.binding), account });
    expect(() => parseCardRequests(JSON.stringify(legacy), binding)).toThrow("Invalid card request state");
  }
  for (const changed of [{ chatId: "-456" }, { threadId: 43 }, { owners: ["777"] }]) {
    const binding = JSON.stringify({ ...JSON.parse(current.binding), ...changed });
    expect(() => parseCardRequests(JSON.stringify(legacy), binding)).toThrow("Invalid card request state");
  }
  const bytes = await readFile(queue.path, "utf8");
  expect(() => parseCardRequests(bytes, "wrong-binding")).toThrow("Invalid card request state");
});

test("an unoffered stored candidate accepts the renamed runtime and refuses another numeric account", async () => {
  const world = await graphWorld(), draft = candidate(world.root), telegram = fakeTelegram();
  expect(await world.store.lock()).toBe(true);
  try { await world.store.save(draft); } finally { await world.store.unlock(); }
  const ctx = { persona: "eunji" as const, account: AFTER, store: world.store, dataDir: world.dataDir,
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot",
      chatId: "-123", threadId: null }, transport: telegram.transport, now: () => new Date(AT),
    attemptId: () => "rename-offer" };
  expect(await offerCandidate({ ...ctx, account: OTHER_ACCOUNTS[0]! }, draft.id))
    .toEqual({ status: "refused", reason: "account_mismatch" });
  expect(telegram.sent).toHaveLength(0);
  expect(await offerCandidate(ctx, draft.id)).toMatchObject({ status: "offered", candidateId: draft.id });
  expect(telegram.sent).toHaveLength(1);
  expect((await world.store.read()).drafts[0]!.ownerReview!.account).toEqual(BEFORE);
});

test("deal requests, button decisions, CLI approval, and persona input survive a handle rename", async () => {
  const world = await graphWorld();
  const persistOffered = async (base: NormalDraft): Promise<NormalDraft> => {
    const sending = beginReviewDelivery(base, { attemptId: "rename-preview", chatId: "-123", at: AT });
    const sent = settleReviewDelivery(sending, { state: "sent", at: AT, messageId: 99 });
    await world.store.save(base);
    await world.store.save(sending, base);
    await world.store.save(sent, sending);
    return sent;
  };

  // 1. Deal requests accept both ID-only and legacy handle-bearing bindings after rename.
  const dealQueueBefore = dealRequests(world.dataDir, runtime(BEFORE));
  const req = [{ id: "deal-1", at: AT, status: "pending" as const, reason: null }];
  await dealQueueBefore.save(req);
  const dealQueueAfter = dealRequests(world.dataDir, runtime(AFTER));
  expect(await dealQueueAfter.read()).toEqual(req);
  const legacyDeal = {
    version: 1,
    binding: JSON.stringify([BEFORE, "-123", 42, ["555"]]),
    requests: req,
  };
  await writeFile(join(world.dataDir, `deal-requests-${BEFORE.id}.json`), JSON.stringify(legacyDeal));
  expect(await dealQueueAfter.read()).toEqual(req);
  for (const account of OTHER_ACCOUNTS) {
    await writeFile(join(world.dataDir, `deal-requests-${account.id}.json`), JSON.stringify(legacyDeal));
    await expect(dealRequests(world.dataDir, runtime(account)).read()).rejects.toThrow("invalid_deal_requests");
  }

  // 2. Button decision accepts renamed runtime on a candidate created & offered under the old handle.
  expect(await world.store.lock()).toBe(true);
  try {
    const draft = await persistOffered(candidate(world.root));
    const press = {
      queryId: "q-rename",
      fromId: "555",
      chatId: "-123",
      threadId: null,
      messageId: 99,
      data: `a:${draft.id}:${draft.ownerReview!.contentHash.slice(0, 16)}`,
    };
    const rejectedOther = await recordNormalizedButtonDecision(press, {
      persona: "eunji", runtime: runtime(OTHER_ACCOUNTS[0]!), store: world.store, now: () => NOW,
    });
    expect(rejectedOther).toEqual({ status: "refused", reason: "account", queryId: "q-rename" });
    const approved = await recordNormalizedButtonDecision(press, {
      persona: "eunji", runtime: runtime(AFTER), store: world.store, now: () => NOW,
    });
    expect(approved).toMatchObject({ status: "approved", duplicate: false, candidateId: draft.id });
  } finally {
    await world.store.unlock();
  }

  // 3. CLI approve/reject accepts renamed runtime for a candidate stored under the old handle.
  let cliDraft: NormalDraft;
  expect(await world.store.lock()).toBe(true);
  try {
    const base = createReviewCandidate({ persona: "eunji", main: "Second stored candidate survives a renamed handle.",
      account: BEFORE, media: null, createdAt: AT, publicMediaRoot: join(world.root, "media") });
    cliDraft = await persistOffered(base);
  } finally { await world.store.unlock(); }
  const envFile = join(world.root, "runtime.env");
  const envValues: Readonly<Record<string, string>> = {
    SNS_PERSONA: "eunji",
    SNS_OPERATION_MODE: "review",
    SNS_THREADS_TRANSPORT: "web-api",
    THREADS_USER_ID: AFTER.id,
    THREADS_USERNAME: AFTER.username,
    SNS_BROWSER_ACCOUNT_ID: AFTER.browserUserId,
    SNS_REVIEW_OWNER_ID: "555",
    SNS_REVIEW_CHAT_ID: "-123",
  };
  const selection = JSON.stringify({
    contentHash: cliDraft.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "cli-rename", text: "reject", at: AT, userId: "555", chatId: "-123" },
  });
  const cliResult = await runApprovedPublish(
    ["reject", cliDraft.id],
    {
      publishTransport: "web-api",
      environment: async () => envValues,
      processEnv: { SNS_ENV_PATH: envFile, SNS_DATA_DIR: world.dataDir },
      paths: {
        eunji: { envPath: envFile, dataDir: world.dataDir, lockPath: join(world.root, "publish.lock"), cdpUrl: "http://127.0.0.1:9222", deployment: "sns" },
        jieun: { envPath: join(world.root, "jieun.env"), dataDir: join(world.root, "jieun"), lockPath: join(world.root, "j.lock"), cdpUrl: "http://127.0.0.1:9222", deployment: "sns" },
      },
      stageRoot: join(world.root, "stage"),
      now: () => NOW,
      identity: () => { throw new Error("unused"); },
      text: () => { throw new Error("unused"); },
      reader: () => { throw new Error("unused"); },
      photo: () => { throw new Error("unused"); },
    },
    async () => selection,
  );
  expect(cliResult).toEqual({ code: 0, value: { status: "rejected", draftId: cliDraft.id } });

  // 5. Persona input accepts renamed runtime when numeric IDs match authority.
  const authority = {
    account: { persona: "eunji" as const, accountNamespace: "app" as const, accountId: BEFORE.id, username: BEFORE.username, browserAccountId: BEFORE.browserUserId },
    dataDir: world.dataDir,
    excludedRoots: [resolve(import.meta.dir, "../../..")],
  };
  const personaStore = await openPersonaInputStore(authority);
  const slackRuntime: ReviewRuntime = { account: AFTER, ownerUserIds: ["U0123456789"], chatId: "C0123456789" };
  const personaResult = await recordSlackPersonaInput(
    { eventId: "EvRename1", userId: "U0123456789", channelId: "C0123456789", ts: "1793100000.123456", text: "/persona 커피 좋아함", eventTimeMs: NOW },
    { bot: { id: "B1", username: "sns_bot" }, runtime: slackRuntime, authority, store: personaStore, now: NOW },
  );
  expect(personaResult.disposition).toBe("accepted");
});
