import { expect, test } from "bun:test";
import { dailyPostGate, postingGate } from "../../../src/content/invitation-photo";
import type { NormalDraft, NormalSnapshot } from "../../../src/content/normal-posts";

// KST day 2026-11-05 runs from 2026-11-04T15:00Z to 2026-11-05T15:00Z.
const dayStart = Date.UTC(2026, 10, 4, 15), dayEnd = dayStart + 24 * 3600_000;
const iso = (at: number) => new Date(at).toISOString();
const base = (over: Partial<NormalDraft>): NormalDraft => ({ id: "d", createdAt: iso(dayStart - 3600_000), persona: "eunji", kind: "normal",
  main: "m", reply: "", links: [], images: [], status: "draft", ...over });
const snap = (...drafts: NormalDraft[]): NormalSnapshot => ({ drafts, protectedMains: [] });
const noon = dayStart + 12 * 3600_000, evening = dayStart + 9 * 3600_000;

test("a published post blocks every later instant of its KST day and reopens exactly at KST midnight", () => {
  const s = snap(base({ status: "published", mainAttemptedAt: iso(evening), mainPublishedAt: iso(evening), publishedAt: iso(evening) }));
  expect(dailyPostGate(s, evening + 3 * 3600_000)).toBe("daily_cap_reached");
  expect(dailyPostGate(s, dayEnd - 1)).toBe("daily_cap_reached");
  expect(dailyPostGate(s, dayEnd)).toBeNull();
  expect(dailyPostGate(s, dayStart)).toBe("daily_cap_reached");
  expect(dailyPostGate(s, dayStart - 1)).toBeNull();
});

test("unresolved and partial attempts reserve the day; a rejected attempt with its marker removed does not", () => {
  const at = iso(evening);
  expect(dailyPostGate(snap(base({ status: "publishing", mainAttemptedAt: at })), evening + 60_000)).toBe("daily_cap_reached");
  expect(dailyPostGate(snap(base({ status: "partial", mainId: "1", mainAttemptedAt: at })), evening + 60_000)).toBe("daily_cap_reached");
  // A draft that never reached a provider (or was reset by a definite pre-effect rejection) leaves no attempt time.
  expect(dailyPostGate(snap(base({ status: "draft" })), evening)).toBeNull();
});

test("an attempt reserves its day even if the draft was later reset to draft status", () => {
  expect(dailyPostGate(snap(base({ status: "draft", mainAttemptedAt: iso(evening) })), evening + 60_000)).toBe("daily_cap_reached");
});

test("a future native schedule consumes its target KST day, not today", () => {
  const publishAt = dayEnd + 4 * 3600_000;
  const s = snap(base({ status: "scheduling", publishChannel: "native-schedule",
    nativeSchedule: { version: 1, publishAt, attemptedAt: noon } }));
  expect(dailyPostGate(s, noon)).toBeNull();
  expect(dailyPostGate(s, publishAt)).toBe("daily_cap_reached");
  expect(dailyPostGate(s, dayEnd + 23 * 3600_000)).toBe("daily_cap_reached");
  expect(dailyPostGate(s, dayEnd + 24 * 3600_000)).toBeNull();
});

test("the cap is Eunji-only and independent of the 17:00-01:00 window and spacing gates", () => {
  const s = snap(base({ status: "published", persona: "jieun", mainAttemptedAt: iso(evening), publishedAt: iso(evening) }));
  expect(dailyPostGate(s, evening + 60_000)).toBeNull();
  const e = snap(base({ status: "published", publishedAt: iso(dayStart + 17 * 3600_000), mainAttemptedAt: iso(dayStart + 17 * 3600_000) }));
  // Posted 17:00 KST; 19:00 KST is inside the window and past spacing, so only the daily gate refuses.
  const seventeen = dayStart + 19 * 3600_000;
  expect(postingGate(e, seventeen, false)).toBeNull();
  expect(dailyPostGate(e, seventeen)).toBe("daily_cap_reached");
  expect(postingGate(snap(), noon, false)).toBe("outside_window");
});
