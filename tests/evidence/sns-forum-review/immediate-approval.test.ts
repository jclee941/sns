import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { configuredPhoto } from "../../../src/engagement/photo-dispatch";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { dispatchApproved, dispatchState, immediateApproval, pendingApprovals } from "../../../src/review/approved-dispatch";
import type { DispatchWait } from "../../../src/review/approved-dispatch";
import { DISPATCH_CHILD_BUDGET_MS, DISPATCH_KILL_GRACE_MS, dispatchArgv, runApprovedDispatch, spawnDispatchChild,
  startApprovedDispatchWorker } from "../../../src/review/approved-dispatch-cli";
import type { DispatchChild, DispatchWorkerPorts } from "../../../src/review/approved-dispatch-cli";
import { acquirePublishTurn, QUEUE_CLI } from "../../../src/config/publish-queue";
import { runReviewButtons } from "../../../src/review/review-buttons-cli";
import type { ButtonCliPorts } from "../../../src/review/review-buttons-cli";
import { callbackData } from "../../../src/review/review-callback";
import { executeApproved, resolveReviewRuntime, REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import type { PublishPorts } from "../../../src/review/review-publish";
import type { ReviewAccount } from "../../../src/review/review-types";
import type { ReviewTelegramTransport } from "../../../src/review/review-telegram";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-11-06T03:00:00Z"); // Noon KST: explicit fresh approval must not wait for a posting window.
const ACCOUNT = { namespace: "app", id: "111", username: "demo_acct", browserUserId: "222" } as const;
const CHAT = "-1005555555", THREAD = 42;
const roots: string[] = [], workers: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop();
  for (const root of roots.splice(0)) await removeTempDir(root);
});

/** A lost wakeup must fail this test in seconds, not at the suite timeout. */
const bounded = <T>(promise: Promise<T>, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} never arrived`)), 15_000); });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
};

async function fixture() {
  const root = await createTempDir("immediate-approval-"); roots.push(root);
  const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
    SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_REVIEW_OWNER_ID: "1001", SNS_REVIEW_CHAT_ID: CHAT,
    SNS_REVIEW_THREAD_ID: String(THREAD), SNS_THREADS_TRANSPORT: "web-api", SNS_WEB_RETRY_AT: "0" };
  const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { ...REVIEW_RUNTIME_PATHS.eunji, dataDir: root,
    envPath: join(root, "runtime.env"), lockPath: join(root, "publish.lock") } };
  const published: string[] = [], calls: { method: string; body: Record<string, unknown> }[] = [];
  let uncertain = false, wait: Promise<void> | undefined, beforeDispatch: Promise<void> | undefined;
  const clock = { now: NOW };
  const entered = Promise.withResolvers<void>();
  const ports: PublishPorts = {
    environment: async () => env, processEnv: { SNS_ENV_PATH: paths.eunji.envPath, SNS_DATA_DIR: root },
    paths, publishTransport: "web-api", stageRoot: join(root, "stage"), now: () => clock.now,
    identity: async () => ({ status: async () => ({ status: "ok", value: { ...ACCOUNT, source: "threads-web-graphql", capturedAt: clock.now } }), close: async () => {} }),
    text: async () => ({ publish: async text => {
      published.push(text); entered.resolve(); await wait;
      return uncertain ? null : { status: "published", id: "333", permalink: `https://www.threads.com/@${ACCOUNT.username}/post/NOW1` };
    }, close: async () => {} }),
    photo: async options => ({ prepare: async () => {
      expect(createHash("sha256").update(await readFile(options.imagePath)).digest("hex")).toBe(options.imageSha256);
    }, submit: async at => {
      published.push(options.caption); entered.resolve(); await wait;
      const dispatch = configuredPhoto({ status: "ok", media: { fbid: "444", code: "PHOTO1", media_type: 1,
        user: { pk: ACCOUNT.browserUserId, username: ACCOUNT.username }, caption: { text: options.caption } } }, options, at);
      if (dispatch === null) throw new Error("Missing fixture dispatch");
      await options.onDispatch?.(dispatch);
      return uncertain ? null : { id: "444", permalink: dispatch.permalink, authorId: ACCOUNT.browserUserId,
        takenAt: at, imageUrl: "https://scontent.example.invalid/photo.png" };
    }, close: async () => {} }),
    reader: async () => { throw new Error("No reconciliation submission"); },
  };
  const telegramEnvironment = async () => ({ SNS_TELEGRAM_BOT_TOKEN: `1234567:${"t".repeat(32)}`,
    SNS_TELEGRAM_BOT_USERNAME: "FixtureReviewBot", SNS_REVIEW_CHAT_ID: CHAT, SNS_REVIEW_THREAD_ID: String(THREAD) });
  const transport: ReviewTelegramTransport = { timeoutMs: 1000, fetch: async (url, init) => {
    const method = new URL(url).pathname.split("/").at(-1);
    if (method === undefined) throw new Error("Missing fixture method");
    const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, body });
    const result = method === "getMe" ? { id: 9999, is_bot: true, username: "FixtureReviewBot" }
      : method === "getChat" ? { id: Number(CHAT), type: "supergroup", is_forum: true }
      : method === "sendMessage" ? { message_id: 50, message_thread_id: THREAD, chat: { id: Number(CHAT) } } : true;
    return Response.json({ ok: true, result });
  } };
  const dispatch = { publish: ports, telegramEnvironment, transport };
  const store = createNormalPostStore(root, ACCOUNT.id);
  let sequence = 0;
  async function candidate(main: string, photo = false, account: ReviewAccount = ACCOUNT) {
    const image = join(root, `${main}.png`), bytes = Buffer.from("fixture-image");
    if (photo) await writeFile(image, bytes);
    const draft = createReviewCandidate({ persona: "eunji", main, account, createdAt: new Date(NOW - 5000 + sequence++).toISOString(),
      media: photo ? { path: image, sha256: createHash("sha256").update(bytes).digest("hex"), mimeType: "image/png", referenceSha256: [] } : null,
      publicMediaRoot: join(root, "media") });
    const sending = beginReviewDelivery(draft, { attemptId: `preview-${main}`, chatId: CHAT, threadId: THREAD, at: new Date(NOW - 4000).toISOString() });
    const sent = settleReviewDelivery(sending, { state: "sent", at: new Date(NOW - 3000).toISOString(), messageId: 31 });
    if (!await store.lock()) throw new Error("Fixture lock");
    try { await store.save(draft); await store.save(sending, draft); await store.save(sent, sending); }
    finally { await store.unlock(); }
    return sent;
  }
  function press(draft: NormalDraft, changes: { from?: number; chat?: number; topic?: number; message?: number; action?: "approve" | "reject"; hash?: string; query?: string } = {}) {
    const data = callbackData(changes.action ?? "approve", draft.id, changes.hash ?? draft.ownerReview?.contentHash ?? "");
    return { update_id: 7001, callback_query: { id: changes.query ?? `query-${draft.id}`, from: { id: changes.from ?? 1001 },
      message: { message_id: changes.message ?? 31, message_thread_id: changes.topic ?? THREAD, chat: { id: changes.chat ?? Number(CHAT) } }, data } };
  }
  async function apply(draft: NormalDraft, changes: Parameters<typeof press>[1] = {}, extra: Partial<ButtonCliPorts> = {}) {
    // The bot has only the sanitized binding and Telegram ports, never publisher/session ports.
    const button: ButtonCliPorts = { environment: ports.environment, processEnv: ports.processEnv, paths, publishTransport: "web-api",
      telegramEnvironment, transport, now: () => NOW, offsetPath: join(root, "offset.json"), stdin: async () => JSON.stringify(press(draft, changes)), ...extra };
    return runReviewButtons(["apply"], button);
  }
  const children: (readonly string[])[] = [], finished: Awaited<ReturnType<typeof runApprovedDispatch>>[] = [];
  const deadlines: { selection: DispatchWait; fire(): void; cancelled: boolean }[] = [];
  const childDone = Promise.withResolvers<void>(), spawned = Promise.withResolvers<void>();
  async function start(waitForIdle = true, watchPort?: DispatchWorkerPorts["watch"]) {
    const worker = await startApprovedDispatchWorker({ publish: ports, spawn: argv => {
      const id = argv.at(-1);
      if (id === undefined) throw new Error("Missing exact selection");
      expect(argv).toEqual(dispatchArgv(paths.eunji.lockPath, id));
      children.push(argv);
      spawned.resolve();
      return { exited: Promise.resolve(beforeDispatch).then(() => runApprovedDispatch(id, dispatch)).then(outcome => {
        finished.push(outcome); if (outcome.status !== "busy") childDone.resolve();
        return outcome.status === "busy" || outcome.status === "error" ? 1 : 0;
      }) };
    }, log() {}, ...(watchPort === undefined ? {} : { watch: watchPort }), deadline(selection, fire) {
      const entry = { selection, fire, cancelled: false };
      deadlines.push(entry);
      return () => { entry.cancelled = true; };
    } });
    workers.push(worker);
    if (waitForIdle) await worker.idle();
    return worker;
  }
  return { root, store, ports, env, calls, candidate, apply, dispatch, published, children, childDone, spawned, finished, start, entered, clock, deadlines,
    setUncertain: () => { uncertain = true; }, setWait: (promise: Promise<void>) => { wait = promise; },
    setBeforeDispatch: (promise: Promise<void>) => { beforeDispatch = promise; } };
}

test.each([false, true])("fresh exact approval wakes the credentialed production publisher once immediately, photo %s", async photo => {
  const w = await fixture(), older = await w.candidate("older"), selected = await w.candidate("selected", photo);
  // A preexisting generic approval must never substitute for the pressed candidate.
  const oldApproval = approveReviewCandidate(older, { contentHash: older.ownerReview?.contentHash ?? "",
    ownerMessage: { source: "telegram-owner", reference: "owner", text: "approve", at: new Date(NOW).toISOString(),
      userId: "1001", chatId: CHAT, threadId: THREAD } });
  if (!await w.store.lock()) throw new Error("Fixture lock");
  try { await w.store.save(oldApproval, older); } finally { await w.store.unlock(); }
  const worker = await w.start();
  expect(w.children).toHaveLength(0);
  expect(await w.apply(selected)).toMatchObject({ code: 0, value: { decision: { status: "approved", duplicate: false } } });
  await w.childDone.promise;
  await worker.idle();
  expect(w.children.map(argv => argv.at(-1))).toEqual([selected.id]);
  expect(w.published).toEqual(["selected"]);
  expect(w.finished).toMatchObject([{ status: "published", receipt: "sent", marked: "done" }]);
  const stored = (await w.store.read()).drafts.find(draft => draft.id === selected.id);
  expect(stored?.ownerReview?.approval?.selection.ownerMessage.reference).toBe(`callback-now-query-${selected.id}`);
  expect(stored?.ownerReview?.approval?.selection.ownerMessage.callback).toEqual({ queryId: `query-${selected.id}`, previewMessageId: 31 });
  expect(stored?.status).toBe("published");
  expect((await w.store.read()).drafts.find(draft => draft.id === older.id)?.status).toBe("draft");
  expect(w.calls.find(call => call.method === "answerCallbackQuery")?.body["text"]).toContain("대기열");
  expect(w.calls.filter(call => call.method === "sendMessage")[0]?.body).toMatchObject({ chat_id: Number(CHAT), message_thread_id: THREAD });
  expect(w.calls.filter(call => call.method === "editMessageReplyMarkup")).toHaveLength(1);
  expect(await w.apply(selected, { query: "duplicate-query" })).toMatchObject({ value: { decision: { status: "approved", duplicate: true } } });
  await worker.idle();
  expect(w.published).toHaveLength(1);
  expect(w.calls.filter(call => call.method === "editMessageReplyMarkup")).toHaveLength(1);
});

test("startup recovers the exact durable approval even when no worker saw its original save event", async () => {
  const w = await fixture(), selected = await w.candidate("recover");
  await w.apply(selected);
  expect(w.published).toEqual([]);
  await w.start();
  expect(w.children.map(argv => argv.at(-1))).toEqual([selected.id]);
  expect(w.published).toEqual(["recover"]);
  await w.start();
  expect(w.published).toEqual(["recover"]);
});

test("an atomic rename wakes the installed watcher and duplicate rename events do not repeat dispatch", async () => {
  const w = await fixture(), selected = await w.candidate("rename");
  await w.apply(selected);
  const path = join(w.root, "drafts", `${selected.id}.json`), temporary = `${path}.pending`;
  await rename(path, temporary);
  const worker = await w.start();
  expect(w.children).toEqual([]);
  await rename(temporary, path);
  await w.childDone.promise;
  await worker.idle();
  expect(w.published).toEqual(["rename"]);
  await rename(path, temporary);
  await rename(temporary, path);
  await worker.stop();
  expect(w.published).toEqual(["rename"]);
});

test("approval events while a selected child is active are scanned after it finishes without losing or substituting selection", async () => {
  const w = await fixture(), first = await w.candidate("active-first"), second = await w.candidate("active-second");
  const release = Promise.withResolvers<void>();
  w.setBeforeDispatch(release.promise);
  const worker = await w.start();
  await w.apply(first);
  // The actual draft-save event may coalesce with the lock removal; wait for the selected spawn without a timer.
  await bounded(w.spawned.promise, "first selected spawn");
  try {
    expect(await w.apply(second)).toMatchObject({ value: { decision: { status: "approved", duplicate: false } } });
  } finally { release.resolve(); }
  await bounded(w.childDone.promise, "first child result");
  await worker.idle();
  expect(w.children.map(argv => argv.at(-1))).toEqual([first.id, second.id]);
  expect(w.published).toEqual(["active-first"]);
  expect(w.finished).toMatchObject([{ status: "published" }, { status: "no_action", reason: "daily_cap_reached" }]);
});

test("an approval saved under the account lock still dispatches when the filesystem never reports the lock removal", async () => {
  // Bun drops the removal notification of a lock directory that is created and removed within a few milliseconds.
  // Model that loss exactly: the data-directory watch never reports the lock, so only the lock's own watch can wake the scan.
  const w = await fixture(), selected = await w.candidate("lost-release"), saved = Promise.withResolvers<void>();
  const worker = await w.start(true, (path, listener) => watch(path, (event, filename) => {
    if (path === w.root && filename?.toString() === `reciprocity-${ACCOUNT.id}.json.lock`) return;
    listener(event, filename);
    if (filename?.toString() === `${selected.id}.json`) saved.resolve();
  }));
  const approved = approveReviewCandidate(selected, { contentHash: selected.ownerReview?.contentHash ?? "",
    ownerMessage: { source: "telegram-owner", reference: "callback-now-lost-release", text: "approve", at: new Date(NOW).toISOString(),
      userId: "1001", chatId: CHAT, threadId: THREAD, callback: { queryId: "lost-release", previewMessageId: 31 } } });
  if (!await w.store.lock()) throw new Error("Fixture lock");
  try {
    await w.store.save(approved, selected);
    // The watcher has now seen the saved approval while the lock still exists and has declined to dispatch.
    await bounded(saved.promise, "draft save event");
    expect(w.children).toEqual([]);
  } finally { await w.store.unlock(); }
  await bounded(w.childDone.promise, "dispatch after lock removal");
  await worker.idle();
  expect(w.children.map(argv => argv.at(-1))).toEqual([selected.id]);
  expect(w.published).toEqual(["lost-release"]);
});

test("coalesced rename events during the real publication attempt cannot create a second selected dispatch", async () => {
  const w = await fixture(), selected = await w.candidate("active-rename");
  const release = Promise.withResolvers<void>();
  w.setWait(release.promise);
  const worker = await w.start();
  await w.apply(selected);
  await w.entered.promise;
  try {
    const path = join(w.root, "drafts", `${selected.id}.json`), bytes = await readFile(path);
    for (let index = 0; index < 3; index++) {
      const temporary = `${path}.${index}.tmp`;
      await writeFile(temporary, bytes);
      await rename(temporary, path);
    }
    expect(w.children).toHaveLength(1);
  } finally { release.resolve(); }
  await w.childDone.promise;
  await worker.idle();
  expect(w.children.map(argv => argv.at(-1))).toEqual([selected.id]);
  expect(w.published).toEqual(["active-rename"]);
});

test.each([
  [{ from: 999 }, "owner"], [{ chat: -1007777777 }, "chat"], [{ topic: 43 }, "topic"],
  [{ message: 99 }, "preview_message"], [{ hash: "f".repeat(64) }, "content_changed"],
] as const)("invalid callback %j never queues or starts a publication", async (change, reason) => {
  const w = await fixture(), selected = await w.candidate("invalid");
  expect(await w.apply(selected, change)).toMatchObject({ value: { decision: { status: "refused", reason } } });
  await w.start();
  expect(await pendingApprovals(await resolveReviewRuntime(w.ports))).toEqual([]);
  expect(w.children).toEqual([]);
  expect(w.published).toEqual([]);
});

test("reject and other-account callbacks never create an immediate selection", async () => {
  const w = await fixture(), rejected = await w.candidate("rejected");
  expect(await w.apply(rejected, { action: "reject" })).toMatchObject({ value: { decision: { status: "rejected" } } });
  const foreign = await w.candidate("foreign", false, { ...ACCOUNT, id: "999", browserUserId: "888" });
  expect(await w.apply(foreign)).toMatchObject({ value: { decision: { status: "refused", reason: "account" } } });
  await w.start();
  expect(w.children).toEqual([]);
});

test("a duplicate older callback approval never acquires the new immediate policy", async () => {
  const w = await fixture(), selected = await w.candidate("legacy");
  const approved = approveReviewCandidate(selected, { contentHash: selected.ownerReview?.contentHash ?? "",
    ownerMessage: { source: "telegram-owner", reference: "callback-legacy-query", text: "approve", at: new Date(NOW).toISOString(),
      userId: "1001", chatId: CHAT, threadId: THREAD, callback: { queryId: "legacy-query", previewMessageId: 31 } } });
  if (!await w.store.lock()) throw new Error("Fixture lock");
  try { await w.store.save(approved, selected); } finally { await w.store.unlock(); }
  expect(await w.apply(selected)).toMatchObject({ value: { decision: { duplicate: true } } });
  expect(immediateApproval((await w.store.read()).drafts[0]!)).toBeNull();
  await w.start();
  expect(w.children).toEqual([]);
  expect(await runApprovedDispatch(selected.id, w.dispatch)).toMatchObject({ status: "error", reason: "invalid_selection" });
});

test("provider holds and the daily admission report blocked outcomes without creating a public attempt", async () => {
  const w = await fixture(), first = await w.candidate("first"), second = await w.candidate("second");
  await w.apply(first);
  expect(await runApprovedDispatch(first.id, w.dispatch)).toMatchObject({ status: "published" });
  await w.apply(second);
  expect(await runApprovedDispatch(second.id, w.dispatch)).toMatchObject({ status: "no_action", reason: "daily_cap_reached", receipt: "sent" });
  const held = await fixture(), selected = await held.candidate("held");
  held.env.SNS_WEB_RETRY_AT = String(NOW + 60_000);
  await held.apply(selected);
  expect(await runApprovedDispatch(selected.id, held.dispatch)).toMatchObject({ status: "wait", retryAt: NOW + 60_000, receipt: "sent" });
  expect(held.published).toEqual([]);
  expect((await held.store.read()).drafts[0]?.mainAttemptedAt).toBeUndefined();
  expect(w.published).toEqual(["first"]);
});

test.each([
  { outcome: { status: "published", permalink: "https://fabricated.invalid/post" } },
  { state: "handled", outcome: { status: "published", id: "invented", permalink: "https://fabricated.invalid/post" } },
  { state: "unknown" }, { state: "waiting", retryAt: "tomorrow" },
  { state: "waiting", retryAt: -1 }, { state: "waiting", retryAt: 1.5 },
  { state: "handled", approvalHash: "f".repeat(64) }, { state: "handled", draftId: "wrong" },
])("malformed or fabricated sidecar %j cannot provide publication evidence", async fields => {
  const w = await fixture(), selected = await w.candidate("boundary");
  await w.apply(selected);
  const stored = (await w.store.read()).drafts[0];
  if (stored?.ownerReview?.approval === undefined) throw new Error("Missing fixture approval");
  await mkdir(join(w.root, "approved-dispatch"));
  await writeFile(join(w.root, "approved-dispatch", `${selected.id}.json`), JSON.stringify({
    version: 1, draftId: selected.id, approvalHash: stored.ownerReview.approval.approvalHash, ...fields,
  }));
  expect(await runApprovedDispatch(selected.id, w.dispatch)).toEqual({ status: "error", reason: "invalid_selection" });
  expect(w.published).toEqual([]);
  expect((await w.store.read()).drafts[0]?.status).toBe("draft");
});

test("a valid suppression receipt never claims a pristine draft was published", async () => {
  const w = await fixture(), selected = await w.candidate("suppressed");
  await w.apply(selected);
  const stored = (await w.store.read()).drafts[0];
  if (stored?.ownerReview?.approval === undefined) throw new Error("Missing fixture approval");
  await mkdir(join(w.root, "approved-dispatch"));
  await writeFile(join(w.root, "approved-dispatch", `${selected.id}.json`), JSON.stringify({
    version: 1, draftId: selected.id, approvalHash: stored.ownerReview.approval.approvalHash, state: "handled",
  }));
  expect(await runApprovedDispatch(selected.id, w.dispatch)).toEqual({ status: "refused", reason: "not_pending", receipt: "skipped" });
  expect(w.published).toEqual([]);
});

test("a persisted known-no-dispatch wait survives restart and resumes only its exact selection at the provider deadline", async () => {
  const w = await fixture(), selected = await w.candidate("deadline");
  const retryAt = NOW + 60_000;
  w.env.SNS_WEB_RETRY_AT = String(retryAt);
  await w.apply(selected, { query: "actual-owner-wait-query" });
  expect(await runApprovedDispatch(selected.id, w.dispatch)).toMatchObject({ status: "wait", retryAt });
  const stored = (await w.store.read()).drafts[0], hash = stored?.ownerReview?.approval?.approvalHash;
  if (hash === undefined) throw new Error("Missing fixture approval");
  expect(JSON.parse(await readFile(join(w.root, "approved-dispatch", `${selected.id}.json`), "utf8"))).toEqual({
    version: 1, draftId: selected.id, approvalHash: hash, state: "waiting", retryAt, reason: "provider_wait",
  });
  expect(stored?.ownerReview?.approval?.selection.ownerMessage.callback?.queryId).toBe("actual-owner-wait-query");
  const accountRelease = Promise.withResolvers<() => void>();
  const worker = await w.start(false, (path, listener) => {
    if (path === w.root) accountRelease.resolve(() => listener("rename", `reciprocity-${ACCOUNT.id}.json.lock`));
    return watch(path, () => {});
  });
  await bounded(worker.idle(), "startup scan");
  const startupDeadline = w.deadlines.at(-1), selection = { draftId: selected.id, approvalHash: hash, retryAt };
  if (startupDeadline === undefined) throw new Error("Missing startup deadline");
  expect(startupDeadline.selection).toEqual(selection);
  expect(w.children).toEqual([]); // No idle flock or child while waiting.
  expect(await w.apply(selected, { query: "duplicate-wait-query" })).toMatchObject({ value: { decision: { duplicate: true } } });
  // Even a duplicate press releases the account lock. Deliver its hint explicitly so the rescan re-arms before advancing time.
  (await bounded(accountRelease.promise, "account watch registration"))();
  await bounded(worker.idle(), "duplicate callback release scan");
  const deadline = w.deadlines.at(-1);
  if (deadline === undefined) throw new Error("Missing bound deadline");
  expect(startupDeadline.cancelled).toBe(true);
  expect(deadline.cancelled).toBe(false);
  expect(deadline.selection).toEqual(selection);
  expect(w.children).toEqual([]);
  w.clock.now = retryAt;
  startupDeadline.fire(); // The canceled registration cannot wake the worker.
  await bounded(worker.idle(), "canceled deadline delivery");
  expect(w.children).toEqual([]);
  deadline.fire();
  await bounded(worker.idle(), "provider deadline dispatch");
  expect(w.children.map(argv => argv.at(-1))).toEqual([selected.id]);
  expect(w.published).toEqual(["deadline"]);
  expect(await dispatchState(await resolveReviewRuntime(w.ports), selected.id, hash)).toEqual({ state: "handled" });
  expect((await dispatchApproved(selected.id, w.ports)).outcome.status).toBe("already_published");
  deadline.fire(); // A stale/duplicate timer delivery cannot replay publication.
  await bounded(worker.idle(), "duplicate deadline delivery");
  expect(w.published).toHaveLength(1);
});

test("provider extension re-arms one exact wait and rechecks the provider before resuming", async () => {
  const w = await fixture(), selected = await w.candidate("extended");
  const first = NOW + 60_000, extended = first + 60_000;
  w.env.SNS_WEB_RETRY_AT = String(first);
  await w.apply(selected);
  await runApprovedDispatch(selected.id, w.dispatch);
  const worker = await w.start();
  w.env.SNS_WEB_RETRY_AT = String(extended);
  w.clock.now = first;
  w.deadlines.at(-1)?.fire();
  await worker.idle();
  expect(w.finished).toMatchObject([{ status: "wait", retryAt: extended }]);
  expect(w.published).toEqual([]);
  expect(w.deadlines.at(-1)?.selection).toMatchObject({ draftId: selected.id, retryAt: extended });
  w.clock.now = extended;
  w.deadlines.at(-1)?.fire();
  await worker.idle();
  expect(w.published).toEqual(["extended"]);
  expect(w.children).toHaveLength(2);
});

test("a deadline revalidates account binding and never retries an intervening unknown intent", async () => {
  const w = await fixture(), selected = await w.candidate("intervening");
  w.env.SNS_WEB_RETRY_AT = String(NOW + 60_000);
  await w.apply(selected);
  await runApprovedDispatch(selected.id, w.dispatch);
  const worker = await w.start(), deadline = w.deadlines.at(-1);
  if (deadline === undefined) throw new Error("Missing bound deadline");
  w.env.SNS_WEB_RETRY_AT = "0";
  w.setUncertain();
  expect((await executeApproved(selected.id, w.ports)).status).toBe("uncertain");
  deadline.fire();
  await worker.idle();
  expect(w.published).toEqual(["intervening"]);
  expect(w.finished).toMatchObject([{ status: "unresolved" }]);
  expect((await w.store.read()).drafts[0]?.status).toBe("publishing");

  const other = await fixture(), draft = await other.candidate("changed-account");
  other.env.SNS_WEB_RETRY_AT = String(NOW + 60_000);
  await other.apply(draft);
  await runApprovedDispatch(draft.id, other.dispatch);
  const changedWorker = await other.start(), bound = other.deadlines.at(-1);
  Object.assign(other.env, { THREADS_USER_ID: "999" });
  other.clock.now = NOW + 60_000;
  bound?.fire();
  await changedWorker.idle();
  expect(other.children).toEqual([]);
  expect(other.published).toEqual([]);
});

test("graceful shutdown cancels an exact provider deadline without starting a child", async () => {
  const w = await fixture(), selected = await w.candidate("cancel-wait");
  w.env.SNS_WEB_RETRY_AT = String(NOW + 60_000);
  await w.apply(selected);
  await runApprovedDispatch(selected.id, w.dispatch);
  const worker = await w.start(), deadline = w.deadlines.at(-1);
  if (deadline === undefined) throw new Error("Missing bound deadline");
  await worker.stop();
  expect(deadline.cancelled).toBe(true);
  w.clock.now = NOW + 60_000;
  deadline.fire();
  expect(w.children).toEqual([]);
  expect(w.published).toEqual([]);
});

test("crash after uncertain dispatch or confirmed publication cannot replay an unknown public effect", async () => {
  for (const uncertain of [false, true]) {
    const w = await fixture(), selected = await w.candidate(`crash-${uncertain}`);
    if (uncertain) w.setUncertain();
    await w.apply(selected);
    expect((await dispatchApproved(selected.id, w.ports)).outcome.status).toBe(uncertain ? "uncertain" : "published");
    // Simulate losing only the outcome write: the authoritative publication reservation/receipt already exists.
    await rm(join(w.root, "approved-dispatch", `${selected.id}.json`));
    await w.start();
    expect(w.finished).toMatchObject([{ status: uncertain ? "unresolved" : "already_published" }]);
    expect(w.published).toEqual([`crash-${uncertain}`]);
  }
});

test("approval remains queued through account-lock contention and wakes on its real release", async () => {
  const w = await fixture(), selected = await w.candidate("contended");
  await w.apply(selected);
  if (!await w.store.lock()) throw new Error("Fixture lock");
  expect((await dispatchApproved(selected.id, w.ports)).outcome.status).toBe("busy");
  const worker = await w.start();
  expect(w.children).toEqual([]);
  expect(w.published).toEqual([]);
  const next = Promise.withResolvers<void>(), base = w.ports.text;
  const text: PublishPorts["text"] = async options => {
    const publisher = await base(options);
    return { ...publisher, publish: async body => { const result = await publisher.publish(body); next.resolve(); return result; } };
  };
  Object.assign(w.ports, { text });
  await w.store.unlock();
  await next.promise;
  await worker.idle();
  expect(w.published).toEqual(["contended"]);
});

test("worker bounds selected concurrency and drains an in-flight publication during shutdown", async () => {
  const w = await fixture(), first = await w.candidate("running"), second = await w.candidate("next");
  const release = Promise.withResolvers<void>();
  w.setWait(release.promise);
  await w.apply(first);
  await w.apply(second);
  const worker = await w.start(false);
  await w.entered.promise;
  try {
    expect(w.children).toHaveLength(1);
    let stopped = false;
    const stopping = worker.stop().then(() => { stopped = true; });
    expect(stopped).toBe(false);
    release.resolve();
    await stopping;
    expect(stopped).toBe(true);
    expect(w.published).toEqual(["running"]);
    expect(await pendingApprovals(await resolveReviewRuntime(w.ports))).toEqual([second.id]);
  } finally { release.resolve(); }
});

test("wrong runtime account and changed image bytes stop before any public attempt", async () => {
  const w = await fixture(), selected = await w.candidate("bytes", true);
  await w.apply(selected);
  await writeFile(join(w.root, "bytes.png"), "changed");
  expect(await runApprovedDispatch(selected.id, w.dispatch)).toMatchObject({ status: "blocked", reason: "media_unverified" });
  expect(w.published).toEqual([]);
  const other = await fixture(), draft = await other.candidate("binding");
  await other.apply(draft);
  const ports = { ...other.ports, environment: async () => ({ ...other.env, THREADS_USER_ID: "999" }) };
  expect(await runApprovedDispatch(draft.id, { ...other.dispatch, publish: ports })).toMatchObject({ status: "error", reason: "account" });
  expect(other.published).toEqual([]);
});

test.each(["", "43"])("missing or mismatched publisher forum topic %s prevents publication and feedback", async topic => {
  const w = await fixture(), selected = await w.candidate("route");
  await w.apply(selected);
  w.calls.length = 0;
  const dispatch = { ...w.dispatch, telegramEnvironment: async () => ({
    ...await w.dispatch.telegramEnvironment(), SNS_REVIEW_THREAD_ID: topic,
  }) };
  expect(await runApprovedDispatch(selected.id, dispatch)).toMatchObject({ status: "error", reason: "invalid_route" });
  expect(w.published).toEqual([]);
  expect(w.calls).toEqual([]);
});

test("native scheduled reservations keep their status and are never submitted by immediate dispatch", async () => {
  const w = await fixture(), selected = await w.candidate("reserved", true);
  await w.apply(selected);
  const approved = (await w.store.read()).drafts[0];
  if (approved === undefined || approved.ownerReview?.media === null || approved.ownerReview?.media === undefined) throw new Error("Missing fixture media");
  const scheduling: NormalDraft = { ...approved, status: "scheduling", publishChannel: "native-schedule",
    ownerApprovalHash: approved.ownerReview.approval?.approvalHash, images: [approved.ownerReview.media.path],
    nativeSchedule: { version: 1, attemptedAt: NOW, publishAt: NOW + 86_400_000 } };
  const receipted: NormalDraft = { ...scheduling, nativeSchedule: { ...scheduling.nativeSchedule!,
    receipt: { draftId: "private-draft", itemId: "private-item", uploadId: "123", imageSha256: approved.ownerReview.media.sha256,
      authorId: ACCOUNT.browserUserId, attemptedAt: NOW } } };
  const dispatched: NormalDraft = { ...receipted, nativeSchedule: { ...receipted.nativeSchedule!, scheduleAttemptedAt: NOW } };
  const scheduled: NormalDraft = { ...dispatched, status: "scheduled", nativeSchedule: { ...dispatched.nativeSchedule!, verifiedAt: NOW } };
  if (!await w.store.lock()) throw new Error("Fixture lock");
  try {
    await w.store.save(scheduling, approved); await w.store.save(receipted, scheduling);
    await w.store.save(dispatched, receipted); await w.store.save(scheduled, dispatched);
  } finally { await w.store.unlock(); }
  await w.start();
  expect(w.children).toEqual([]);
  expect((await executeApproved(selected.id, w.ports)).status).toBe("refused");
  expect((await w.store.read()).drafts[0]).toEqual(scheduled);
  expect(w.published).toEqual([]);
});

test("a button press waits for a briefly held store lock and is recorded in the same run", async () => {
  const w = await fixture(), selected = await w.candidate("button-wait");
  if (!await w.store.lock()) throw new Error("Fixture lock");
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); if (sleeps.length === 3) await w.store.unlock(); };
  const result = await w.apply(selected, {}, { sleep });
  expect(sleeps).toEqual([250, 250, 250]);
  expect(result.code).toBe(0);
  expect(result.value).toMatchObject({ status: "applied", decision: { status: "approved", candidateId: selected.id } });
});

test("a store lock held past the bounded wait still reports busy", async () => {
  const w = await fixture(), selected = await w.candidate("button-busy");
  if (!await w.store.lock()) throw new Error("Fixture lock");
  let waited = 0;
  const result = await w.apply(selected, {}, { sleep: async ms => { waited += ms; } });
  await w.store.unlock();
  expect(waited).toBe(10_000);
  expect(result).toEqual({ code: 1, value: { status: "busy" } });
});

/** The first child for one selection reserves its public attempt, then never settles: TERM is ignored and only KILL
 * ends its group. A child that is not admitted never reaches the reservation and dies on TERM, like the waiting queue
 * wrapper. Every later child runs the real exact dispatch. */
async function stalledWorker(w: Awaited<ReturnType<typeof fixture>>, stalledId: string, admit = true) {
  const timers: { ms: number; fire(): void; cancelled: boolean }[] = [], logs: Record<string, unknown>[] = [];
  const signals: string[] = [], spawned: string[] = [], exit = Promise.withResolvers<number>();
  const armed = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const worker = await startApprovedDispatchWorker({ publish: w.ports, log: event => { logs.push(event); },
    budgetTimer: (ms, fire) => {
      const entry = { ms, fire, cancelled: false };
      timers.push(entry); armed.resolve();
      return () => { entry.cancelled = true; };
    },
    spawn: (argv): DispatchChild => {
      const id = argv.at(-1);
      if (id === undefined) throw new Error("Missing exact selection");
      expect(argv).toEqual(dispatchArgv(w.ports.paths.eunji.lockPath, id));
      spawned.push(id); started.resolve();
      if (id !== stalledId || spawned.filter(other => other === id).length > 1) return { exited: runApprovedDispatch(id, w.dispatch).then(outcome => { w.finished.push(outcome); return 0; }) };
      const killGroup = (signal: "SIGTERM" | "SIGKILL") => {
        signals.push(signal);
        if (signal === "SIGKILL") exit.resolve(137); else if (!admit) exit.resolve(143);
      };
      return admit ? { exited: exit.promise, entered: executeApproved(id, w.ports).then(() => NOW), killGroup }
        : { exited: exit.promise, entered: new Promise<number>(() => {}), killGroup };
    } });
  workers.push(worker);
  return { worker, timers, logs, signals, spawned, armed, started };
}

test("a stalled admitted child gets TERM then KILL at its lock-entry budget; the watcher continues and never replays it", async () => {
  const w = await fixture(), stalled = await w.candidate("stalled"), next = await w.candidate("after-stall");
  w.setUncertain();
  await w.apply(stalled);
  await w.apply(next);
  const s = await stalledWorker(w, stalled.id);
  await bounded(s.armed.promise, "budget armed at lock entry");
  expect(s.timers).toMatchObject([{ ms: DISPATCH_CHILD_BUDGET_MS, cancelled: false }]);
  const reserved = (await w.store.read()).drafts.find(draft => draft.id === stalled.id);
  expect(reserved?.status).toBe("publishing");
  s.timers[0]!.fire();
  expect(s.signals).toEqual(["SIGTERM"]);
  expect(s.logs).toContainEqual({ event: "approved_dispatch_timeout", kind: "approved", draftId: stalled.id,
    budgetMs: DISPATCH_CHILD_BUDGET_MS, graceMs: DISPATCH_KILL_GRACE_MS });
  expect(s.timers[1]?.ms).toBe(DISPATCH_KILL_GRACE_MS);
  expect(s.spawned).toEqual([stalled.id]); // TERM alone does not settle the group.
  s.timers[1]!.fire();
  expect(s.signals).toEqual(["SIGTERM", "SIGKILL"]);
  await s.worker.idle();
  expect(s.spawned.slice(0, 2)).toEqual([stalled.id, next.id]);
  expect(s.logs).toContainEqual({ event: "approved_dispatch_kill", kind: "approved", draftId: stalled.id });
  expect(s.logs).toContainEqual({ event: "approved_dispatch_finish", draftId: stalled.id, exitCode: 137, timedOut: true, escalated: true });
  // A later scan may report the interrupted attempt, but only as unresolved: nothing is submitted again.
  await w.start();
  await s.worker.idle();
  const reports = w.finished.filter(outcome => "draftId" in outcome && outcome.draftId === stalled.id);
  expect(reports.length).toBeGreaterThan(0);
  expect(reports.map(outcome => outcome.status)).toEqual(reports.map(() => "unresolved"));
  expect(w.published.filter(text => text === "stalled")).toHaveLength(1);
  const after = (await w.store.read()).drafts.find(draft => draft.id === stalled.id);
  expect({ status: after?.status, mainAttemptedAt: after?.mainAttemptedAt })
    .toEqual({ status: "publishing", mainAttemptedAt: reserved?.mainAttemptedAt });
});

test("shutdown drains an admitted stalled child only until its budget and ends a child still waiting in the queue", async () => {
  const w = await fixture(), stalled = await w.candidate("stop-admitted");
  w.setUncertain();
  await w.apply(stalled);
  const s = await stalledWorker(w, stalled.id);
  await bounded(s.armed.promise, "budget armed");
  let stopped = false;
  const stopping = s.worker.stop().then(() => { stopped = true; });
  await Promise.resolve();
  expect(stopped).toBe(false);
  expect(s.signals).toEqual([]);
  s.timers[0]!.fire();
  s.timers[1]!.fire();
  await bounded(stopping, "bounded shutdown");
  expect(s.signals).toEqual(["SIGTERM", "SIGKILL"]);
  expect((await w.store.read()).drafts[0]?.status).toBe("publishing");

  const q = await fixture(), queued = await q.candidate("stop-queued");
  await q.apply(queued);
  const u = await stalledWorker(q, queued.id, false);
  await bounded(u.started.promise, "queued spawn");
  await bounded(u.worker.stop(), "shutdown of a queued child");
  expect(u.signals).toEqual(["SIGTERM"]);
  expect(u.timers.map(timer => timer.ms)).toEqual([DISPATCH_KILL_GRACE_MS]);
  expect(u.timers[0]?.cancelled).toBe(true);
  expect(u.logs).toContainEqual({ event: "approved_dispatch_shutdown_unadmitted", kind: "approved", draftId: queued.id,
    budgetMs: DISPATCH_CHILD_BUDGET_MS, graceMs: DISPATCH_KILL_GRACE_MS });
  expect(q.published).toEqual([]);
  expect(await pendingApprovals(await resolveReviewRuntime(q.ports))).toEqual([queued.id]);
});

test("the real queued child reports lock entry and its whole process group releases the publish lock on TERM", async () => {
  const root = await createTempDir("dispatch-group-"); roots.push(root);
  const lock = join(root, "publish.lock"), holder = await acquirePublishTurn(lock, "-");
  if (holder === null) throw new Error("Missing fixture turn");
  const child = spawnDispatchChild([process.execPath, join(import.meta.dir, "../../..", QUEUE_CLI), lock, "-",
    "/bin/sh", "-c", "exec sleep 3600"]);
  try {
    const released = Date.now(); // real elapsed time: the spawned child reports its own wall-clock entry
    await holder.ticket.close(); await holder.lease.close();
    expect(await bounded(child.entered!, "lock entry")).toBeGreaterThanOrEqual(released);
    child.killGroup!("SIGTERM");
    // `exited` waits for every stderr holder, so the inner command (and its inherited lease) is gone too.
    expect(await bounded(child.exited, "group exit")).not.toBe(0);
    const again = await acquirePublishTurn(lock, "-");
    expect(again).not.toBeNull();
    await again?.ticket.close(); await again?.lease.close();
  } finally {
    try { child.killGroup!("SIGKILL"); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
  }
});
