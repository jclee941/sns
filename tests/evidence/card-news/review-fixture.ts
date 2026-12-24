import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { assetPath, writePrivateAsset } from "../../../src/review/review-generate";
import { serveOnce } from "../../../src/integrations/one-time-media";
import { ACCOUNT, graphWorld, sha256, MEDIA_BASE, graphTimestamp, MEDIA_ID } from "../approved-graph/fixture";
import { COPY, syntheticBackground } from "./fixture";
import type { NormalDraft } from "../../../src/content/normal-posts";

export async function cardWorld(approved = true, imageProvider: "cpa" | "openai" = "cpa", now?: number) {
  const world = await graphWorld();
  if (now !== undefined) world.clock.now = now;
  await writeFile(world.envPath, (await Bun.file(world.envPath).text()) +
    "SNS_CARD_NEWS_ENABLED=true\nSNS_PUBLIC_MEDIA_BASE=https://media.example\nSNS_REVIEW_THREAD_ID=5\nSNS_CARD_REVIEW_THREAD_ID=42\n");
  const slides = [];
  for (let index = 0; index < 5; index++) {
    const bytes = syntheticBackground(index), hash = sha256(bytes);
    const media = { path: assetPath(world.dataDir, hash, "image/png"), sha256: hash, mimeType: "image/png" as const, referenceSha256: [hash] };
    await writePrivateAsset(media, { bytes });
    slides.push(media);
  }
  const at = new Date(world.clock.now - 60_000).toISOString();
  const draft = { ...createReviewCandidate({ persona: "eunji", main: COPY.caption, account: ACCOUNT, media: slides[0]!,
    slides, normalTheme: "card-news", createdAt: at, publicMediaRoot: join(world.dataDir, "media") }), topic: COPY.topic,
    imageProvenance: { provider: imageProvider, model: "gpt-image-2.5", mode: "text" as const,
      scene: "card-news:fixture:1", aspectRatio: "4:5" as const, imageSize: "1024x1536" as const, generatedAt: at } };
  let selected: NormalDraft = draft;
  await world.store.lock();
  try {
    await world.store.save(draft);
    if (approved) {
      const sending = beginReviewDelivery(draft, { attemptId: "card-preview", chatId: "-123", threadId: 42, at });
      const sent = settleReviewDelivery(sending, { state: "sent", messageId: 99, at });
      selected = approveReviewCandidate(sent, { contentHash: sent.ownerReview!.contentHash,
        ownerMessage: { source: "telegram-owner", reference: "callback-now-card-owner", text: "공개", at,
          userId: "555", chatId: "-123", threadId: 42, callback: { queryId: "card-owner", previewMessageId: 99 } } });
      await world.store.save(sending, draft); await world.store.save(sent, sending); await world.store.save(selected, sent);
    }
  } finally { await world.store.unlock(); }
  return { ...world, draft: selected, slides };
}

/** Scripted container statuses keyed `child1`..`child5` (creation order) or `parent`; the last entry repeats, unscripted containers are FINISHED. */
export type ContainerScript = Readonly<Record<string, readonly string[]>>;
export function carouselNetwork(world: Pick<Awaited<ReturnType<typeof cardWorld>>, "stageDir" | "clock">, lost = false, script: ContainerScript = {}) {
  const writes: { path: string; params: URLSearchParams }[] = [];
  const statusReads: Record<string, number> = {};
  const fetched: string[] = [];
  const children: string[] = [];
  let sequence = 7000000000, parent = "", caption = "";
  const statusOf = (path: string): string | null => {
    const index = children.findIndex(id => path === `/v1.0/${id}`);
    const key = index >= 0 ? `child${index + 1}` : path === `/v1.0/${parent}` ? "parent" : null;
    if (key === null) return null;
    const reads = statusReads[key] = (statusReads[key] ?? 0) + 1, scripted = script[key];
    return scripted === undefined ? "FINISHED" : scripted[Math.min(reads, scripted.length) - 1]!;
  };
  return { writes, fetched, children, statusReads, fetch: async (request: Request): Promise<Response> => {
    const url = new URL(request.url), path = url.pathname;
    if (url.origin === MEDIA_BASE) return serveOnce(world.stageDir, path.split("/").at(-1)!, world.clock.now);
    if (path === "/v1.0/me") return Response.json({ id: ACCOUNT.id, username: ACCOUNT.username });
    if (request.method === "POST") {
      const params = new URLSearchParams(await request.text()); writes.push({ path, params });
      if (path.endsWith("/threads_publish")) {
        expectParent(params.get("creation_id") === parent);
        if (lost) throw new Error("lost response");
        return Response.json({ id: MEDIA_ID });
      }
      if (params.get("media_type") === "IMAGE") {
        expectParent(params.get("is_carousel_item") === "true");
        const imageUrl = new URL(params.get("image_url")!);
        const response = await serveOnce(world.stageDir, imageUrl.pathname.split("/").at(-1)!, world.clock.now);
        expectParent(response.status === 200);
        fetched.push(sha256(new Uint8Array(await response.arrayBuffer())));
        const id = String(++sequence); children.push(id); return Response.json({ id });
      }
      expectParent(params.get("media_type") === "CAROUSEL" && params.get("children") === children.join(","));
      caption = params.get("text")!;
      parent = String(++sequence); return Response.json({ id: parent });
    }
    if (path === `/v1.0/${MEDIA_ID}`) return Response.json({ id: MEDIA_ID, username: ACCOUNT.username, text: caption,
      media_type: "CAROUSEL_ALBUM", is_reply: false, timestamp: graphTimestamp(world.clock.now),
      permalink: `https://www.threads.net/@${ACCOUNT.username}/post/CARD1`,
      children: { data: children.map((_, index) => ({ id: String(9000000000 + index), media_type: "IMAGE" })) } });
    const status = statusOf(path);
    if (status !== null) return Response.json({ status });
    throw new Error(`unexpected fixture path ${path}`);
  } };
}
function expectParent(value: boolean): void { if (!value) throw new Error("invalid carousel wire contract"); }
