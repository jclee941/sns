import { onTestFinished } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DealProduct, DealBatch } from "../../../src/content/deal-source";
import { DEAL_THEME, saveDealBatch } from "../../../src/content/deal-source";
import { readEnv } from "../../../src/config/env";
import { runDealConfirm } from "../../../src/content/deal-confirm-cli";
import { PartnersApiError } from "../../../src/integrations/coupang-partners-api";
import { watchPriceRequests } from "../../../src/content/deal-price-signal";
import { dealCopy } from "../../../src/content/deal-card";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { createReviewCandidate, beginReviewDelivery, settleReviewDelivery, approveReviewCandidate } from "../../../src/review/review";
import { assetPath, writePrivateAsset } from "../../../src/review/review-generate";
import { ACCOUNT, graphWorld, sha256 } from "../approved-graph/fixture";
import { syntheticBackground } from "../card-news/fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export { ACCOUNT };
export const NOW = Date.parse("2026-11-15T09:00:00.000Z");
/** A product as collected since 2026-12-10: Coupang's own row facts and no Lowchart reference. */
export const product = (id = "123", extra: Partial<DealProduct> = {}): DealProduct => ({
  productId: id, name: `상품 ${id}`, productUrl: `https://www.coupang.com/vp/products/${id}`,
  affiliateUrl: `https://link.coupang.com/a/deal${id}`, imageUrl: `https://thumbnail.coupangcdn.com/products/${id}.jpg`,
  salePrice: 10000, category: "쿠팡 특가", observedAt: new Date(NOW).toISOString(), itemId: "100",
  source: "algumon", community: "뽐뿌", isRocket: true, isFreeShipping: true, searchQuery: `상품 ${id}`, ...extra,
});
/** A product stored before 2026-12-10 with its Lowchart average, saving and history; it must stay readable. */
export const legacyProduct = (id = "123", extra: Partial<DealProduct> = {}): DealProduct => ({
  productId: id, name: `상품 ${id}`, productUrl: `https://www.coupang.com/vp/products/${id}`,
  affiliateUrl: `https://link.coupang.com/a/deal${id}`, imageUrl: `https://thumbnail.coupangcdn.com/products/${id}.jpg`,
  originalPrice: 20000, salePrice: 10000, discountRate: 50, category: "식품", observedAt: new Date(NOW).toISOString(),
  itemId: "100", priceHistory: { lowest: 10000, average: 13000, highest: 16000, current: 10000,
    allTimeLow: true, observedAt: new Date(NOW).toISOString(), source: "lowchart", category: ["식품", "생수/음료"] },
  source: "algumon", coupangBadge: "역대가", ...extra,
});
export const products = () => ["123", "456", "789"].map(id => product(id));
/** Real file handoff and confirmation worker with a synthetic Partners catalog. */
export function priceWorker(world: { dataDir: string; envPath: string; clock: { now: number } }, items: readonly DealProduct[]) {
  const control = { delta: 0, calls: 0, auto: true, missingItem: false, unavailable: false, elapsed: 0 };
  let pending: Promise<unknown> | undefined;
  const watcher = watchPriceRequests(world.dataDir, () => {
    if (!control.auto || pending) return;
    pending = runDealConfirm(["run"], {
      dataDir: world.dataDir, environment: () => readEnv(world.envPath), now: () => world.clock.now,
      partners: () => ({
        search: async (_query, options) => {
          if (!options?.fresh) throw new Error("expected a live check");
          control.calls++;
          if (control.elapsed) world.clock.now += control.elapsed;
          if (control.unavailable) throw new PartnersApiError("partners_rate_limited");
          return items.map(p => ({ productId: p.productId, itemId: control.missingItem ? undefined : p.itemId,
            vendorItemId: new URL(p.productUrl).searchParams.get("vendorItemId") ?? undefined,
            name: p.name, price: p.salePrice + control.delta, imageUrl: p.imageUrl }));
        },
        deeplink: async () => { throw new Error("confirmation must not create a new URL"); },
      }),
    }).finally(() => { pending = undefined; });
  });
  onTestFinished(async () => { watcher.close(); await pending; });
  return control;
}
export function batch(accountId = ACCOUNT.id, extra: Partial<DealBatch> = {}): DealBatch {
  return { version: 1, accountId, batchId: "deal-2026-11-15-1", observedAt: new Date(NOW).toISOString(),
    status: "available", products: products(), ...extra };
}
export const historicalChannelBatch = () => batch(ACCOUNT.id, { products: [
  product("123", { channelId: "기본값" }), product("456", { channelId: "sns-deal" }),
] });
export async function temporary() {
  const root = await createTempDir("sns-deals-");
  onTestFinished(() => removeTempDir(root));
  return root;
}
export async function dealWorld(approved = true, automatic = false, owner = false, now?: number, selectedProducts = products(), pinnedReply?: string) {
  const world = await graphWorld();
  world.clock.now = now ?? (owner ? Date.parse("2026-11-16T08:00:00+09:00") : NOW);
  await writeFile(world.envPath, (await Bun.file(world.envPath).text()) +
    "SNS_DEAL_ENABLED=true\nSNS_CARD_NEWS_ENABLED=true\nSNS_CARD_AUTO_PUBLISH=true\nSNS_PUBLIC_MEDIA_BASE=https://media.example\n" +
    "SNS_REVIEW_THREAD_ID=5\nSNS_CARD_REVIEW_THREAD_ID=42\n");
  const data = batch(ACCOUNT.id, { products: selectedProducts }), at = new Date(world.clock.now - 1000).toISOString();
  const copy = dealCopy(data.products, data.batchId, Date.parse(at));
  const slides = [];
  for (let i = 0; i < 5; i++) {
    const bytes = syntheticBackground(i), hash = sha256(bytes);
    const media = { path: assetPath(world.dataDir, hash, "image/png"), sha256: hash,
      mimeType: "image/png" as const, referenceSha256: [hash] };
    await writePrivateAsset(media, { bytes });
    slides.push(media);
  }
  const draft = createReviewCandidate({ persona: "eunji", main: copy.caption, account: ACCOUNT, media: slides[0]!, slides,
    normalTheme: DEAL_THEME, createdAt: at, publicMediaRoot: join(world.dataDir, "media"),
    dealCandidate: { batchId: data.batchId, observedAt: data.observedAt, products: data.products,
      ...(pinnedReply === undefined ? {} : { pinnedReply }),
      ...(copy.headlineVariant === undefined ? {} : { headlineVariant: copy.headlineVariant }),
      ...(owner ? { requestId: "deal-owner-2026-11-16-1" } : automatic ? { requestId: "deal-auto-2026-11-15" } : {}) } });
  let selected = draft;
  await world.store.lock();
  try {
    await world.store.save(draft);
    if (approved || automatic || owner) {
      const sending = beginReviewDelivery(draft, { attemptId: "deal-preview", chatId: "-123", threadId: 42, at });
      const sent = settleReviewDelivery(sending, { state: "sent", messageId: 99, at });
      selected = approved ? approveReviewCandidate(sent, { contentHash: sent.ownerReview!.contentHash,
        ownerMessage: { source: "telegram-owner", reference: "callback-now-deal-owner", text: "공개", at,
          userId: "555", chatId: "-123", threadId: 42, callback: { queryId: "deal-owner", previewMessageId: 99 } } }) : sent;
      await world.store.save(sending, draft);
      await world.store.save(sent, sending);
      if (approved) await world.store.save(selected, sent);
    }
  } finally { await world.store.unlock(); }
  // Production runs the Coupang confirm job every five minutes; these worlds model that it has just passed for this draft
  // whenever the test moves the clock. Tests of the confirmation itself set `coupangConfirm.auto = false`.
  const coupangConfirm = priceWorker(world, selectedProducts);
  const checkPath = join(world.dataDir, "deal-coupang-checks", `${selected.id}.json`);
  const confirm = (at: number) => {
    if (!coupangConfirm.auto || selected.ownerReview === undefined) return;
    mkdirSync(dirname(checkPath), { recursive: true });
    writeFileSync(checkPath, JSON.stringify({ version: 1, draftId: selected.id, contentHash: selected.ownerReview.contentHash,
      at: new Date(at).toISOString(), result: "passed", reasons: [] }));
  };
  let clockNow = world.clock.now;
  Object.defineProperty(world.clock, "now", { configurable: true, enumerable: true, get: () => clockNow,
    set: (value: number) => { clockNow = value; confirm(value); } });
  confirm(clockNow);
  return { ...world, draft: selected, slides, coupangConfirm, coupangCheckPath: checkPath };
}
