import type { NormalSnapshot } from "./normal-posts";

function textKey(text: string): string { return text.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase(); }
export function duplicatesPublishedText(main: string, protectedMains: readonly string[]): boolean {
  const key = textKey(main);
  return protectedMains.some(previous => textKey(previous) === key);
}
/** Includes every authored candidate as well as known/ambiguous publication evidence. */
export function duplicatesKnownText(snapshot: NormalSnapshot, main: string): boolean {
  return duplicatesPublishedText(main, [...snapshot.protectedMains, ...snapshot.drafts.map(draft => draft.main)]);
}
