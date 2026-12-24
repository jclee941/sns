import { expect, test } from "bun:test";
import { join } from "node:path";
import { approvalQueue, dispatchApproved, dispatchState } from "../../../src/review/approved-dispatch";
import { resolveReviewRuntime } from "../../../src/review/review-publish";
import { runApprovedDispatch, startApprovedDispatchWorker } from "../../../src/review/approved-dispatch-cli";
import { runApprovedPublish } from "../../../src/review/approved-publish-cli";
import { ApprovedPublishError, executeApproved } from "../../../src/review/review-publish";
import { cardWorld, carouselNetwork } from "./review-fixture";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { assetPath, writePrivateAsset } from "../../../src/review/review-generate";
import { sha256 } from "../approved-graph/fixture";
import { syntheticBackground } from "./fixture";

function fakeWait(clock: { now: number }) {
  let scheduled = false;
  const pending: { at: number; resolve: () => void }[] = [];
  const advance = () => {
    scheduled = false;
    clock.now = Math.min(...pending.map(item => item.at));
    for (const item of pending.filter(item => item.at <= clock.now)) {
      pending.splice(pending.indexOf(item), 1);
      item.resolve();
    }
    if (pending.length > 0) { scheduled = true; queueMicrotask(advance); }
  };
  return (milliseconds: number) => new Promise<void>(resolve => {
    pending.push({ at: clock.now + milliseconds, resolve });
    if (!scheduled) { scheduled = true; queueMicrotask(advance); }
  });
}

test("six slow correct public slides dispatch together before any reservation", async () => {
  const world = await cardWorld(false), bytes = syntheticBackground(5), hash = sha256(bytes);
  const sixth = { ...world.slides[0]!, path: assetPath(world.dataDir, hash, "image/png"), sha256: hash };
  await writePrivateAsset(sixth, { bytes });
  const slides = [...world.slides, sixth], at = new Date(world.clock.now - 60_000).toISOString();
  const draft = { ...world.draft, ...createReviewCandidate({ persona: "eunji", main: world.draft.main,
    account: world.draft.ownerReview!.account, media: slides[0]!, slides, normalTheme: "card-news",
    createdAt: at, publicMediaRoot: join(world.dataDir, "media") }) };
  const sending = beginReviewDelivery(draft, { attemptId: "slow-preview", chatId: "-123", threadId: 42, at });
  const sent = settleReviewDelivery(sending, { state: "sent", messageId: 99, at });
  const selected = approveReviewCandidate(sent, { contentHash: sent.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "callback-now-slow-owner", text: "공개", at,
      userId: "555", chatId: "-123", threadId: 42, callback: { queryId: "slow-owner", previewMessageId: 99 } } });
  await world.store.lock();
  try {
    await world.store.save(draft);
    await world.store.save(sending, draft);
    await world.store.save(sent, sending);
    await world.store.save(selected, sent);
  } finally { await world.store.unlock(); }
  const network = carouselNetwork(world), start = world.clock.now, latencies = [10_000, 11_000, 12_000, 13_000, 10_000, 13_000];
  let checks = 0, active = 0, peak = 0;
  const wait = fakeWait(world.clock);
  const result = await executeApproved(selected.id, { ...world.ports, publishTransport: "graph", wait,
    fetch: async request => {
      if (new URL(request.url).origin !== "https://media.example") return network.fetch(request);
      active++; peak = Math.max(peak, active);
      await wait(latencies[checks++ % latencies.length]!);
      active--;
      return network.fetch(request);
    } });
  if (result.status === "blocked") {
    expect(result.reason).toBe("media_unavailable");
    expect(network.writes).toHaveLength(0);
    expect((await world.store.read()).drafts.find(item => item.id === selected.id)?.graphDispatch).toBeUndefined();
  }
  expect(result.status).toBe("published");
  expect(checks).toBe(6);
  expect(peak).toBe(6);
  expect(world.clock.now - start).toBe(13_000);
  expect(network.fetched).toEqual(slides.map(slide => slide.sha256));
  expect(network.writes.filter(write => write.params.get("media_type") === "IMAGE")).toHaveLength(6);
});

test("one unavailable slide exhausts its own budget without a reservation", async () => {
  const world = await cardWorld(), network = carouselNetwork(world), start = world.clock.now;
  const wait = fakeWait(world.clock);
  let unavailable: string | undefined, checks = 0;
  const result = await executeApproved(world.draft.id, { ...world.ports, publishTransport: "graph", wait,
    fetch: async request => {
      if (new URL(request.url).origin !== "https://media.example") return network.fetch(request);
      unavailable ??= request.url;
      if (request.url !== unavailable) return network.fetch(request);
      checks++;
      await wait(Math.min(45_000, 60_000 - (world.clock.now - start)));
      throw new Error("public media timeout");
    } });
  expect(result).toEqual({ status: "blocked", draftId: world.draft.id, reason: "media_unavailable" });
  expect(world.clock.now - start).toBe(60_000);
  expect(checks).toBe(2);
  expect(network.writes).toHaveLength(0);
  expect((await world.store.read()).drafts.find(item => item.id === world.draft.id)?.graphDispatch).toBeUndefined();
});

test("an approved carousel survives a pre-reservation media outage and publishes once when available", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  let available = false;
  const ports = { ...world.ports, publishTransport: "web-api" as const,
    fetch: (request: Request) => new URL(request.url).origin === "https://media.example" && !available
      ? Promise.resolve(new Response(null, { status: 503 })) : network.fetch(request) };
  const runtime = await resolveReviewRuntime(ports), hash = world.draft.ownerReview!.approval!.approvalHash;
  const first = await dispatchApproved(world.draft.id, ports);
  const state = await dispatchState(runtime, world.draft.id, hash);
  available = true;
  const early = await dispatchApproved(world.draft.id, ports);
  expect(state?.state).toBe("waiting");
  expect(first.outcome.status).toBe("wait");
  expect(early.outcome.status).toBe("wait");
  expect(network.writes).toHaveLength(0);
  expect((await world.store.read()).drafts.find(draft => draft.id === world.draft.id))
    .toMatchObject({ status: "draft" });
  if (state?.state !== "waiting") throw new Error("missing media retry");
  expect(await approvalQueue(runtime, world.clock.now)).toMatchObject({ pending: [],
    wait: { draftId: world.draft.id, retryAt: state.retryAt } });
  world.clock.now = state.retryAt;
  expect((await approvalQueue(runtime, world.clock.now)).pending).toContain(world.draft.id);
  expect((await dispatchApproved(world.draft.id, ports)).outcome.status).toBe("published");
  expect((await dispatchApproved(world.draft.id, ports)).outcome.status).toBe("already_published");
  expect(network.writes).toHaveLength(7);
  expect(JSON.parse(await Bun.file(join(world.dataDir, "approved-dispatch", `${world.draft.id}.json`)).text()).state).toBe("handled");
});

test("the worker arms and fires a persisted media deadline after restart", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  const ports = { ...world.ports, publishTransport: "web-api" as const, fetch: network.fetch };
  const failed = await dispatchApproved(world.draft.id, { ...ports, fetch: request =>
    new URL(request.url).origin === "https://media.example"
      ? Promise.resolve(new Response(null, { status: 503 })) : network.fetch(request) });
  if (failed.outcome.status !== "wait") throw new Error("missing media wait");
  let fire: (() => void) | undefined, children = 0;
  const worker = await startApprovedDispatchWorker({ publish: ports, log() {},
    deadline(selection, callback) {
      expect(selection.retryAt).toBe(failed.outcome.status === "wait" ? failed.outcome.retryAt : 0);
      fire = callback;
      return () => {};
    },
    spawn(argv) {
      children++;
      expect(argv.at(-1)).toBe(world.draft.id);
      return { exited: dispatchApproved(world.draft.id, ports).then(result => {
        expect(result.outcome.status).toBe("published");
        return 0;
      }) };
    } });
  try {
    await worker.idle();
    expect(children).toBe(0);
    expect(fire).toBeDefined();
    world.clock.now = failed.outcome.retryAt;
    fire!();
    await worker.idle();
    expect(children).toBe(1);
    expect(network.writes).toHaveLength(7);
  } finally { await worker.stop(); }
});

test("short public preflight retries recover without consuming another dispatch attempt", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  let checks = 0;
  const result = await dispatchApproved(world.draft.id, { ...world.ports, publishTransport: "web-api",
    fetch: request => new URL(request.url).origin === "https://media.example" && checks++ < 2
      ? Promise.resolve(new Response(null, { status: 503 })) : network.fetch(request) });
  expect(result.outcome.status).toBe("published");
  expect(checks).toBe(7);
  expect(network.writes).toHaveLength(7);
});

test("persistent media failure expires after fifteen minutes and reports the real reason only in the card topic", async () => {
  const world = await cardWorld(), network = carouselNetwork(world), start = world.clock.now;
  const ports = { ...world.ports, wait: fakeWait(world.clock), publishTransport: "web-api" as const, fetch: (request: Request) =>
    new URL(request.url).origin === "https://media.example"
      ? Promise.resolve(new Response(null, { status: 503 })) : network.fetch(request) };
  const runtime = await resolveReviewRuntime(ports), hash = world.draft.ownerReview!.approval!.approvalHash;
  const delays: number[] = [];
  for (let index = 0; index < 6; index++) {
    const result = await dispatchApproved(world.draft.id, ports);
    if (result.outcome.status !== "wait") throw new Error("missing bounded wait");
    delays.push(result.outcome.retryAt - world.clock.now);
    world.clock.now = result.outcome.retryAt;
  }
  expect(delays).toEqual([30_000, 60_000, 120_000, 300_000, 300_000, 30_000]);
  expect(world.clock.now - start).toBe(900_000);
  const messages: Record<string, unknown>[] = [];
  const dispatch = { publish: ports,
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz",
      SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot", SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5",
      SNS_REVIEW_BOT_DEDICATED: "true" }),
    transport: { timeoutMs: 1000, fetch: async (url: string, init: RequestInit) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      messages.push(body);
      return Response.json({ ok: true, result: { message_id: 77, message_thread_id: 42, chat: { id: -123 } } });
    } } };
  expect(await runApprovedDispatch(world.draft.id, dispatch)).toMatchObject({ status: "blocked", reason: "media_unavailable" });
  expect(messages[0]).toMatchObject({ chat_id: -123, message_thread_id: 42 });
  expect(String(messages[0]!["text"])).toContain("• 원인: 게시할 이미지를 읽지 못했어요.");
  expect(await dispatchState(runtime, world.draft.id, hash)).toMatchObject({ state: "handled",
    mediaRetry: { reason: "media_unavailable", firstBlockedAt: start } });
  const count = messages.length;
  expect(await runApprovedDispatch(world.draft.id, dispatch)).toMatchObject({ status: "refused", reason: "not_pending", receipt: "skipped" });
  expect(messages).toHaveLength(count);
  expect(network.writes).toHaveLength(0);
});

test("legacy handled sidecars remain suppressed because their original reason is unknowable", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  const path = join(world.dataDir, "approved-dispatch", `${world.draft.id}.json`);
  const text = JSON.stringify({ version: 1, draftId: world.draft.id,
    approvalHash: world.draft.ownerReview!.approval!.approvalHash, state: "handled" });
  await Bun.write(path, text);
  expect((await dispatchApproved(world.draft.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch })).outcome)
    .toEqual({ status: "refused", reason: "not_pending" });
  expect(await Bun.file(path).text()).toBe(text);
  expect(network.writes).toHaveLength(0);
});

test("operator plan refuses a cover-only plan and execute uses the full Graph carousel", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  const ports = { ...world.ports, publishTransport: "web-api" as const, fetch: network.fetch };
  expect(await runApprovedPublish(["plan", world.draft.id], ports))
    .toEqual({ code: 1, value: { status: "refused", reason: "carousel_requires_graph" } });
  expect(network.writes).toHaveLength(0);
  expect((await runApprovedPublish(["execute", world.draft.id], ports)).value.status).toBe("published");
  expect(network.writes).toHaveLength(7);
  expect(network.writes.filter(write => write.params.get("media_type") === "IMAGE")).toHaveLength(5);
});

test.each(["owner", "account", "route", "hold", "identity", "bytes", "daily"] as const)(
  "media retry revalidates the %s gate before Graph writes", async gate => {
    const world = await cardWorld(), network = carouselNetwork(world);
    const ports = { ...world.ports, publishTransport: "web-api" as const, fetch: network.fetch };
    const first = await dispatchApproved(world.draft.id, { ...ports, fetch: request =>
      new URL(request.url).origin === "https://media.example"
        ? Promise.resolve(new Response(null, { status: 503 })) : network.fetch(request) });
    if (first.outcome.status !== "wait") throw new Error("missing media wait");
    world.clock.now = first.outcome.retryAt;
    const env = await ports.environment(world.envPath);
    const changes: Record<string, string> = gate === "owner" ? { SNS_REVIEW_OWNER_ID: "999" }
      : gate === "account" ? { THREADS_USER_ID: "9999999999" }
      : gate === "route" ? { SNS_CARD_REVIEW_THREAD_ID: "43" }
      : gate === "hold" ? { SNS_GRAPH_RETRY_AT: String(world.clock.now + 60_000) } : {};
    if (gate === "bytes") await Bun.write(world.slides[4]!.path, "changed bytes");
    if (gate === "daily") {
      await world.store.lock();
      try { await world.store.save({ id: "existing-original", kind: "normal", persona: "eunji", main: "existing",
        reply: "", images: [], links: [], createdAt: new Date(world.clock.now).toISOString(), status: "published",
        publishedAt: new Date(world.clock.now).toISOString() }); } finally { await world.store.unlock(); }
    }
    const result = await dispatchApproved(world.draft.id, { ...ports, environment: async () => ({ ...env, ...changes }),
      fetch: request => gate === "identity" && new URL(request.url).pathname === "/v1.0/me"
        ? Promise.resolve(Response.json({ id: "9999999999", username: "wrong_account" })) : network.fetch(request) })
      .catch(error => {
        if (!(error instanceof ApprovedPublishError)) throw error;
        return { outcome: { status: "refused", reason: error.reason } };
      });
    expect(result.outcome.status).not.toBe("published");
    expect(network.writes).toHaveLength(0);
  });

test("an unresolved Graph reservation made during a media wait is never repeated", async () => {
  const world = await cardWorld(), network = carouselNetwork(world, true);
  const ports = { ...world.ports, publishTransport: "web-api" as const, fetch: network.fetch };
  const first = await dispatchApproved(world.draft.id, { ...ports, fetch: request =>
    new URL(request.url).origin === "https://media.example"
      ? Promise.resolve(new Response(null, { status: 503 })) : network.fetch(request) });
  if (first.outcome.status !== "wait") throw new Error("missing media wait");
  expect((await executeApproved(world.draft.id, ports)).status).toBe("uncertain");
  expect((await dispatchApproved(world.draft.id, ports)).outcome.status).toBe("unresolved");
  world.clock.now = first.outcome.retryAt;
  expect((await dispatchApproved(world.draft.id, ports)).outcome.status).toBe("unresolved");
  expect(network.writes).toHaveLength(7);
});
