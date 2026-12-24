// How a published text ends. Owner 2026-11-30 ("다른부분도 분석해줘 지속적유지가능하게 . 반복안되게"): every post kind used to
// end with a question to the reader, and each generator only compared whole texts. This one reading of an ending is what
// the generators' repetition guards and the daily repetition metric share, so a new frame is caught without a new phrase list.
export type PostClosing = "reader_question" | "question" | "statement";

const READER = /다들|너희|여러분/u;
/** The last line decides: no final question mark is a statement, a question that calls the readers is a reader question. */
export function postClosing(main: string): PostClosing {
  const last = main.trim().split(/\n+/u).at(-1) ?? "";
  if (!/\?\s*$/u.test(last)) return "statement";
  const sentence = last.split(/(?<=[.!…~])\s+/u).at(-1) ?? last;
  return READER.test(sentence) ? "reader_question" : "question";
}
/** Whether any of the newest `window` earlier texts (oldest first) already ended the same way. */
export function closingRepeats(closing: PostClosing, earlier: readonly string[], window: number): boolean {
  return earlier.slice(-window).some(main => postClosing(main) === closing);
}
/** The last line of each of the newest `count` earlier texts, for a prompt's "do not end like these" data. */
export function recentClosingLines(earlier: readonly string[], count: number): readonly string[] {
  return earlier.slice(-count).map(main => main.trim().split(/\n+/u).at(-1) ?? "").filter(line => line !== "");
}
