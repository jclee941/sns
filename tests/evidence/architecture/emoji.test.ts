import { expect, test } from "bun:test";
import { EMOJI, stripEmoji } from "../../../src/content/emoji";
import { findInFiles, formatHits, repoFiles } from "../shared/source-scan";

const OWNER = "src/content/emoji.ts";

test("emoji character class is defined once in src/content/emoji.ts", () => {
  const files = repoFiles("src/**/*.ts", "deploy/**/*.ts").filter(path => path !== OWNER);
  const hits = findInFiles(files, /\\p\{Extended_Pictographic\}/u);
  expect(formatHits(hits), "Import EMOJI or stripEmoji from src/content/emoji.ts instead of copying the emoji class.").toEqual([]);
});

test("EMOJI stays stateless across repeated calls and stripEmoji cleans compound emoji sequences", () => {
  expect(EMOJI.global).toBe(false);
  expect(EMOJI.sticky).toBe(false);
  expect(EMOJI.test("🔥")).toBe(true);
  expect(EMOJI.test("🔥")).toBe(true);
  expect(stripEmoji("핵심 🔥 정리 ❤️ 1️⃣ 2026년 1월")).toBe("핵심 정리 2026년 1월");
  expect(stripEmoji("가족 👨‍👩‍👧‍👦 여행 🏴󠁧󠁢󠁥󠁮󠁧󠁿 안내")).toBe("가족 여행 안내");
  expect(stripEmoji("🔥❤️")).toBe("");
});
