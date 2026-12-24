import { expect, test } from "bun:test";
import { dailyPostGate } from "../../../src/content/invitation-photo";
import type { NormalDraft } from "../../../src/content/normal-posts";

test("shared daily admission retains both KST dates of one completed midnight-crossing attempt", () => {
  // Given: the same durable record is read by automatic, manual and approved publishers.
  const midnight = Date.UTC(2026, 10, 1, 15);
  const draft: NormalDraft = {
    id: "crossing-midnight", createdAt: new Date(midnight - 60_000).toISOString(), persona: "eunji",
    kind: "normal", main: "One public original", reply: "", links: [], images: [], status: "published",
    mainAttemptedAt: new Date(midnight - 1000).toISOString(), publishedAt: new Date(midnight + 1000).toISOString(),
  };
  const snapshot = { drafts: [draft], protectedMains: [] };
  // When: each calendar day is tested through the shared admission helper.
  const observed = [dailyPostGate(snapshot, midnight - 1), dailyPostGate(snapshot, midnight + 1)];
  // Then: uncertainty about which side of midnight went live never reopens either reservation.
  expect(observed).toEqual(["daily_cap_reached", "daily_cap_reached"]);
});
