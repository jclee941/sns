/** Shared emoji character class (no `g`/`y` flag so `.test()` and `.match()` stay stateless). */
export const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u20e3]/u;

const STRIP_EMOJI = /(?:[#*0-9]\ufe0f?\u20e3|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u20e3\ufe0f\u200d\u{E0020}-\u{E007F}])/gu;

/** Strips emoji (including keycap bases, joiners, variation selectors and tag chars) and collapses spaces. */
export function stripEmoji(text: string): string {
  return text.replace(STRIP_EMOJI, "").replace(/[ \t]+/gu, " ").trim();
}
