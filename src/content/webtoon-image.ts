import { isAbsolute, join } from "node:path";
import { inspectPhotoImage, NANO_BANANA_IMAGE_MODEL, renderNanoBananaImage, sha256Hex } from "../integrations/image-gen";
import { cardImageModelValid, requestGptImage } from "./card-news-image";
import type { GptImageService } from "./card-news-image";
import { WebtoonError, type WebtoonPanel, type WebtoonScript } from "./webtoon";
import { WEBTOON_PANEL_COUNT } from "./webtoon-policy";

const STYLE = "A single square panel of a Korean slice-of-life webtoon. Ink a bold outer contour and finer lines around the eyes and hands. Use flat pastel cel shading, a touch of halftone in shadows and one recurring accent color. Keep backgrounds simple enough to read the action at phone size. Absolutely no text, letters, speech bubbles, sound effects, signs or logos anywhere.";
const CHAR = "Eunji: a 27-year-old Korean office worker (assistant manager), shoulder-length dark brown hair usually in a low loose ponytail with a few stray strands, side-swept bangs, round friendly face, slightly sleepy eyes, small mole under her left eye.";
const SHOTS = [
  "Wide establishing shot. Make the setting and the action or line that starts the story clear in one glance.",
  "Medium shot. Read Eunji's choice through her posture, gaze and a specific gesture.",
  "Detail or action shot. Focus on the hand, object or movement that reveals the consequence of her choice.",
  "Expressive close reaction or action payoff. Land the story's last beat in a single readable silhouette or facial expression.",
] as const satisfies readonly string[] & { readonly length: typeof WEBTOON_PANEL_COUNT };
export const DEFAULT_WEBTOON_IMAGE_MODEL = NANO_BANANA_IMAGE_MODEL;

export async function webtoonImageConfig(dataDir: string, env: Readonly<Record<string, string>>) {
  const model = env["SNS_WEBTOON_IMAGE_MODEL"] || DEFAULT_WEBTOON_IMAGE_MODEL;
  if (model !== NANO_BANANA_IMAGE_MODEL && !cardImageModelValid(model)) throw new WebtoonError("config_invalid_model");
  const path = env["SNS_WEBTOON_REFERENCE"] || join(dataDir, "review-reference", "webtoon-eunji.png");
  if (!isAbsolute(path)) throw new WebtoonError("config_invalid_reference");
  const file = Bun.file(path);
  let bytes: Awaited<ReturnType<typeof file.bytes>>;
  try {
    if (file.size > 25 * 1024 * 1024) throw new WebtoonError("config_invalid_reference");
    bytes = await file.bytes();
  } catch (error) {
    if (error instanceof WebtoonError) throw error;
    if (error instanceof Error) throw new WebtoonError("config_reference_unreadable");
    throw error;
  }
  const image = inspectPhotoImage(bytes);
  if (image?.mime !== "image/png" || !image.complete) throw new WebtoonError("config_invalid_reference");
  try { await new Bun.Image(bytes, { maxPixels: 16_000_000 }).png().bytes(); }
  catch (error) { if (error instanceof Error) throw new WebtoonError("config_invalid_reference"); throw error; }
  return { model, reference: { bytes, mime: image.mime, sha256: sha256Hex(bytes) } } as const;
}

type PanelArt = Pick<WebtoonPanel, "scene" | "outfit"> & Pick<WebtoonScript, "continuity"> & { readonly index: number };

export async function renderWebtoonImage(panel: PanelArt, config: Awaited<ReturnType<typeof webtoonImageConfig>>, service: GptImageService<string | FormData>) {
  const shot = SHOTS[panel.index];
  if (shot === undefined) throw new WebtoonError("invalid_panel_index");
  const prompt = `${STYLE}
Use the reference for Eunji's face and hair only. ${CHAR}
Episode continuity: ${JSON.stringify(panel.continuity)}
Use these designs wherever the scene calls for them. Draw only the characters, props and location visible in this scene.
Scene: ${panel.scene}
Draw Eunji in this exact outfit with its specified colors and belongings: ${panel.outfit}. Omit any badge, lanyard or work bag that is not specified in this outfit.
Framing: ${shot}
Keep Eunji on screen left and her interlocutor on screen right when present. Reserve the top 35% for dialogue to be added later: only quiet background there. Place faces, meaningful gestures and story-critical objects below that band.`;
  if (config.model === NANO_BANANA_IMAGE_MODEL) return renderNanoBananaImage({ prompt, reference: config.reference, aspectRatio: "1:1" }, service);
  const fields = { model: config.model, prompt, n: "1", size: "1024x1024", quality: "high" };
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  body.set("image[]", new File([config.reference.bytes], "eunji.png", { type: config.reference.mime }));
  return requestGptImage({ model: config.model, route: "edits", body }, service);
}
