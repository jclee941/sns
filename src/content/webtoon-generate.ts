import { bunPhotoService, sha256Hex } from "../integrations/image-gen";
import type { NormalSnapshot } from "./normal-posts";
import { DEFAULT_CARD_FONT_PATH } from "./compositor";
import { WebtoonError, webtoonHistory, writeWebtoonScript } from "./webtoon";
import { renderWebtoonImage, webtoonImageConfig } from "./webtoon-image";
import { renderWebtoonPanels } from "./webtoon-render";
import { redditInspiration } from "./webtoon-reddit";
import type { ArticlePorts } from "./card-news-article";
import type { StoryStyle } from "./style-profile";

export async function generateWebtoon(snapshot: NormalSnapshot, config: {
  readonly dataDir: string; readonly env: Readonly<Record<string, string>>; readonly now: number;
}, ports: { readonly fetch?: typeof fetch; readonly reddit?: ArticlePorts; readonly topStyles?: readonly StoryStyle[] } = {}) {
  const { dataDir, env, now } = config;
  const fetcher = ports.fetch ?? fetch;
  const imageConfig = await webtoonImageConfig(dataDir, env);
  const key = env["CLIPROXY_API_KEY"] ?? "";
  if (!/^[!-~]+$/u.test(key)) throw new WebtoonError("config_missing_credentials");
  const base = env["SNS_LLM_BASE_URL"];
  const deadline = performance.now() + 660_000;
  const inspiration = await redditInspiration({ dataDir, now }, ports.reddit);
  const script = await writeWebtoonScript(webtoonHistory(snapshot), {
    environment: env, signal: AbortSignal.timeout(300_000), fetch: fetcher, inspiration,
    ...(ports.topStyles?.length ? { topStyles: ports.topStyles } : {}),
  });
  const service = bunPhotoService({ apiKey: key, ...(base ? { llmBaseUrl: base } : {}) });
  const images = await Promise.all(script.panels.map(async (panel, index) => {
    const image = await renderWebtoonImage({ ...panel, index, continuity: script.continuity }, imageConfig, {
      ...service, fetch: fetcher, timeoutMs: Math.min(300_000, Math.max(1, Math.floor(deadline - performance.now()))),
    });
    switch (image.status) {
      case "failed": return image;
      case "ok": return { ...image, hash: sha256Hex(image.value.bytes) };
      default: { const impossible: never = image; return impossible; }
    }
  }));
  const backgrounds = images.map(image => {
    if (image.status === "failed") throw new WebtoonError(`${image.stage}_${image.reason}`);
    return image;
  });
  if (new Set(backgrounds.map(image => image.hash)).size !== backgrounds.length)
    throw new WebtoonError("duplicate_background");
  const panels = await renderWebtoonPanels(script.panels, backgrounds.map(image => image.value.bytes),
    env["SNS_CARD_FONT_PATH"] || DEFAULT_CARD_FONT_PATH);
  return { caption: script.caption, topic: script.topic, panels, referenceSha256: imageConfig.reference.sha256,
    redditSourceIds: inspiration.map(({ id }) => id) };
}

export type WebtoonPost = Awaited<ReturnType<typeof generateWebtoon>>;
