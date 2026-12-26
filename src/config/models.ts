/**
 * Canonical model IDs, per-role default routes, fallback chain, and append-only readable receipt validators.
 *
 * Keep this module dependency-free (`scanImports` must stay empty) so CI tooling (`scripts/ci/pr-review.mjs`)
 * and runtime workers can load it directly without pulling in environment/state modules.
 *
 * Policy ("no flash, no Claude, no sol"):
 * - Editing a `MODEL_IDS` entry moves every role pointing to that alias together (intended for LiteLLM gateway alias retirements).
 * - To move a single role independently, repoint that role's constant to its own `MODEL_IDS` key rather than mutating
 *   a shared key.
 * - Node overrides (`SNS_*_MODEL`, `SNS_*_IMAGE_MODEL`) in `/state/*.env` shadow these defaults; update or remove pinned
 *   node overrides in the same rollout when bumping a live model ID.
 */
export const MODEL_IDS = {
  hydrogen: "gemini-4-hydrogen",
  neon: "gemini-4-neon",
  aisHydrogen: "ais-4-hydrogen",
  aisNeon: "ais-4-neon",
  nanoBanana: "gemini-nano-banana-2.1",
  flow: "flow-nano-banana-3",
} as const;

export const DEFAULT_COMMENT_MODEL = MODEL_IDS.hydrogen;
export const DEFAULT_POST_LLM_MODEL = MODEL_IDS.neon;
export const DEFAULT_CARD_LLM_MODEL = MODEL_IDS.neon;
export const DEFAULT_CARD_JUDGE_MODEL = MODEL_IDS.hydrogen;
export const CARD_VISION_FALLBACK_MODEL = MODEL_IDS.neon;
export const DEFAULT_MODEL_CHAIN = [
  MODEL_IDS.hydrogen,
  MODEL_IDS.aisHydrogen,
  MODEL_IDS.aisNeon,
] as const;
export const AUTOFIX_MODEL = MODEL_IDS.hydrogen;
export const DEFAULT_PR_REVIEW_MODEL = MODEL_IDS.hydrogen;

export const NANO_BANANA_IMAGE_MODEL = MODEL_IDS.nanoBanana;
export const FLOW_IMAGE_MODEL = MODEL_IDS.flow;
export const GPT_IMAGE_MODEL_PATTERN = /^gpt-image-[a-z0-9][a-z0-9.-]{0,95}$/u;

/** Append-only readable image receipt IDs: never derive from `MODEL_IDS` or remove retired entries while stored drafts exist. */
export const READABLE_NANO_BANANA_IMAGE_MODELS = ["gemini-nano-banana-2.1"] as const;
export const READABLE_FLOW_IMAGE_MODELS = ["flow-nano-banana-2", "flow-nano-banana-pro", "flow-nano-banana-3"] as const;

export type ReadableNanoBananaImageModel = (typeof READABLE_NANO_BANANA_IMAGE_MODELS)[number];
export type ReadableFlowImageModel = (typeof READABLE_FLOW_IMAGE_MODELS)[number];

export const readableNanoBananaImageModel = (value: unknown): value is ReadableNanoBananaImageModel =>
  typeof value === "string" && (READABLE_NANO_BANANA_IMAGE_MODELS as readonly string[]).includes(value);

export const readableFlowImageModel = (value: unknown): value is ReadableFlowImageModel =>
  typeof value === "string" && (READABLE_FLOW_IMAGE_MODELS as readonly string[]).includes(value);
