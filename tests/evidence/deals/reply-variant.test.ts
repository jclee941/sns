import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { executeApproved } from "../../../src/review/review-publish";
import { dealReplyPath, dealReplyVariant } from "../../../src/review/deal-reply";
import { DEAL_DISCLOSURE } from "../../../src/content/deal-source";
import { linkFirstDealReply } from "../../../src/content/deal-card";
import { carouselNetwork } from "../card-news/review-fixture";
import { ACCOUNT, MEDIA_ID, graphTimestamp } from "../approved-graph/fixture";
import { dealWorld, legacyProduct, NOW, product, products } from "./fixture";

const DAY = 86_400_000;

async function replyWorld(now: number, selectedProducts = products(), pinnedReply?: string) {
  const world = await dealWorld(true, false, false, now, selectedProducts, pinnedReply), carousel = carouselNetwork(world);
  const replies: string[] = [];
  const fetch = async (request: Request) => {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname.endsWith("/threads")) {
      const params = new URLSearchParams(await request.clone().text());
      if (params.has("reply_to_id")) { replies.push(params.get("text")!); return Response.json({ id: "99999999" }); }
    }
    if (url.pathname === "/v1.0/99999999") return Response.json({ id: "99999999", username: ACCOUNT.username,
      text: replies.at(-1), is_reply: true, replied_to: { id: MEDIA_ID }, timestamp: graphTimestamp(world.clock.now),
      permalink: `https://www.threads.com/@${ACCOUNT.username}/post/DEALREPLY` });
    return carousel.fetch(request);
  };
  return { world, replies, ports: { ...world.ports, publishTransport: "web-api" as const, fetch } };
}

test("new single-product replies publish the exact preview only once and never select daily wording", async () => {
  const item = product("123", { name: "농심 튀김우동 큰사발면, 111g, 32개", salePrice: 26260 });
  const pinned = linkFirstDealReply(item);
  expect(pinned.split("\n")).toEqual([DEAL_DISCLOSURE, item.affiliateUrl,
    "농심 튀김우동 큰사발면 111g × 32개 · 총 26260원 (개당 약 821원 · 로켓배송 · 무료배송)"]);
  const { world, replies, ports } = await replyWorld(NOW, [item], pinned);
  expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "published", dealReply: "published" });
  const path = dealReplyPath(world.dataDir, world.draft.id);
  const saved = JSON.parse(await readFile(path, "utf8"));
  expect(saved.text).toBe(pinned);
  expect(saved.variant).toBeUndefined();
  world.clock.now += DAY;
  expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "already_published", dealReply: "published" });
  const { id: _id, permalink: _permalink, pin: _pin, observedAt: _at, ...binding } = saved;
  await writeFile(path, JSON.stringify({ ...binding, status: "reserved" }));
  expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "already_published", dealReply: "uncertain" });
  await writeFile(path, JSON.stringify({ ...binding, status: "reserved", text: pinned.replace("821원", "820원") }));
  await expect(executeApproved(world.draft.id, ports)).rejects.toThrow("invalid_deal_reply");
  expect(replies).toEqual([pinned]);
  expect(JSON.parse(await readFile(path, "utf8")).status).toBe("reserved");
});

test("the variant is a pure function of the KST day and alternates daily", () => {
  const kstMorning = Date.parse("2026-11-15T08:00:00+09:00"), kstNight = Date.parse("2026-11-15T23:59:59+09:00");
  expect(dealReplyVariant(kstMorning)).toBe(dealReplyVariant(kstNight));
  expect(dealReplyVariant(kstNight + 2_000)).not.toBe(dealReplyVariant(kstNight));
  expect(dealReplyVariant(kstMorning + 2 * DAY)).toBe(dealReplyVariant(kstMorning));
  expect(new Set([0, 1, 2, 3].map(days => dealReplyVariant(kstMorning + days * DAY)))).toEqual(new Set(["a", "b"]));
});

test.each([0, 1])("the day's variant is stored with one reply that keeps the disclosure and every link (day +%d)", async days => {
  const now = NOW + days * DAY, { world, replies, ports } = await replyWorld(now);
  expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "published", dealReply: "published" });
  expect(replies).toHaveLength(1);
  const record = JSON.parse(await readFile(dealReplyPath(world.dataDir, world.draft.id), "utf8"));
  expect(record.variant).toBe(dealReplyVariant(now));
  expect(record.text).toBe(replies[0]);
  expect(replies[0]!.split("\n")[0]).toBe(DEAL_DISCLOSURE);
  for (const product of world.draft.dealCandidate!.products) expect(replies[0]).toContain(product.affiliateUrl);
  // Products collected since 2026-12-10 carry no Lowchart average, so no saving badge.
  expect(replies[0]).not.toMatch(/\(-\d+%\)/u);
});

test("the two variants differ only in the guidance line", async () => {
  const texts: string[] = [];
  for (const days of [0, 1]) {
    const { world, replies, ports } = await replyWorld(NOW + days * DAY);
    await executeApproved(world.draft.id, ports);
    texts.push(replies[0]!);
  }
  expect(texts[0]).not.toBe(texts[1]);
  const lines = texts.map(text => text.split("\n"));
  expect(lines[0]!.length).toBe(lines[1]!.length);
  expect(lines[0]!.filter((line, index) => line !== lines[1]![index])).toHaveLength(1);
});

test("both headline arms publish identical pinned reply guidance", async () => {
  // Trial-era drafts (2026-12-01..04) hold Lowchart-referenced products; their saving badges stay as published.
  const items = ["123", "456", "789"].map((id, index) => legacyProduct(id, { optionName: index === 0 ? "탄산수, 500ml, 6병" : "택일, 6병 또는 8병" }));
  const repliesByDay: string[] = [];
  for (const day of ["2026-12-01", "2026-12-02"]) {
    const { world, replies, ports } = await replyWorld(Date.parse(day + "T20:00:00+09:00"), items);
    expect(world.draft.dealCandidate?.headlineVariant).toBe(day.endsWith("01") ? "A" : "B");
    expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "published", dealReply: "published" });
    expect(replies).toHaveLength(1);
    repliesByDay.push(replies[0]!);
  }
  expect(repliesByDay[0]).toEqual(repliesByDay[1]);
  expect(repliesByDay[0]).toContain(`1. 탄산수 500ml × 6병 · 10000원 (-23%)\n${items[0]!.affiliateUrl}`);
  expect(repliesByDay[0]).toContain(`2. 상품 456 · 10000원 (-23%)\n${items[1]!.affiliateUrl}`);
});

test("a record saved without a variant still parses and its reply is never sent again", async () => {
  const { world, replies, ports } = await replyWorld(NOW);
  await executeApproved(world.draft.id, ports);
  const path = dealReplyPath(world.dataDir, world.draft.id), sent = JSON.parse(await readFile(path, "utf8"));
  const { variant: _variant, text, ...rest } = sent;
  const legacy = text.split("\n").filter((_line: string, index: number) => index !== 2 && index !== 3).join("\n");
  await mkdir(join(world.dataDir, "deal-replies"), { recursive: true });
  await writeFile(path, JSON.stringify({ ...rest, text: legacy }));
  await executeApproved(world.draft.id, ports);
  expect(replies).toHaveLength(1);
  expect(JSON.parse(await readFile(path, "utf8")).variant).toBeUndefined();
});

test("an earlier saving-badge reply stays bound to its published receipt when the exact option is now available", async () => {
  const items = ["123", "456", "789"].map(id => legacyProduct(id, { optionName: "탄산수, 500ml, 6병" }));
  const { world, ports, replies } = await replyWorld(NOW, items);
  expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "published", dealReply: "published" });
  const path = dealReplyPath(world.dataDir, world.draft.id), record = JSON.parse(await readFile(path, "utf8"));
  const oldText = [DEAL_DISCLOSURE, "", record.text.split("\n")[2], "",
    ...items.flatMap((product, index) => [`${index + 1}. ${product.name} · 10000원 (-23%)`, product.affiliateUrl, ""])].join("\n").trimEnd();
  expect(oldText).not.toBe(record.text);
  const saved = JSON.stringify({ ...record, text: oldText });
  await writeFile(path, saved);
  expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "already_published", dealReply: "published" });
  expect(replies).toHaveLength(1);
  expect(await readFile(path, "utf8")).toBe(saved);
});

test("long affiliate URLs keep their verified options and all links within the 500-character reply budget", async () => {
  // Coupang's own row name of the exact option supplies the verified quantities.
  const items = products().map(product => ({ ...product, name: "탄산수, 500ml, 6병",
    affiliateUrl: product.affiliateUrl + "q".repeat(80) }));
  const { world, ports, replies } = await replyWorld(NOW, items);
  expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "published", dealReply: "published" });
  const [text = ""] = replies;
  expect(text.length).toBeLessThanOrEqual(500);
  expect(text.split("\n")[0]).toBe(DEAL_DISCLOSURE);
  for (const [index, product] of items.entries())
    expect(text).toContain(`${index + 1}. 탄산수 500ml × 6병 · 10000원\n${product.affiliateUrl}`);
});

test("new unit-priced replies include unit price and delivery cleanly while saved legacy replies stay byte-bound", async () => {
  const unitItems = [product("123", { name: "쿠크다스 케이크 과자", salePrice: 16660, searchQuery: "쿠크다스 케이크 과자 77g 15개" })];
  const { world, ports, replies } = await replyWorld(NOW, unitItems);
  expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "published", dealReply: "published" });
  expect(replies[0]).toContain("쿠크다스 케이크 과자 77g × 15개 · 16660원 (77g당 약 1111원 · 로켓배송 · 무료배송)");
  expect(replies[0]).not.toContain("1. 쿠크다스");
  const otherDay = await replyWorld(NOW + DAY, unitItems);
  expect(await executeApproved(otherDay.world.draft.id, otherDay.ports)).toMatchObject({ status: "published", dealReply: "published" });
  const linesA = replies[0]!.split("\n"), linesB = otherDay.replies[0]!.split("\n");
  expect(linesA.length).toBe(linesB.length);
  expect(linesA.filter((line, index) => line !== linesB[index])).toHaveLength(1);
  const path = dealReplyPath(world.dataDir, world.draft.id);
  const saved = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  const legacyGuidance = dealReplyVariant(NOW) === "a" ? "상품별 링크는 아래에 있어." : "아래 링크에서 바로 확인할 수 있어.";
  const legacySaved = `${DEAL_DISCLOSURE}\n\n${legacyGuidance}\n\n1. 쿠크다스 케이크 과자 · 16660원\n${unitItems[0]!.affiliateUrl}`;
  await writeFile(path, JSON.stringify({ ...saved, text: legacySaved }));
  expect(await executeApproved(world.draft.id, ports)).toMatchObject({ status: "already_published", dealReply: "published" });
  expect(replies).toHaveLength(1);
});
