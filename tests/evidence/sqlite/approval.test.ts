import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dailyPostGate } from "../../../src/content/invitation-photo";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { approvalQueue, dispatchApproved } from "../../../src/review/approved-dispatch";
import { executeApproved, resolveReviewRuntime } from "../../../src/review/review-publish";
import type { PublishPorts } from "../../../src/review/review-publish";
import { readCoreDrafts } from "../../../src/storage/core-storage";
import { createApprovalFixture, NOW } from "./watch-process";

test.each([
  [{ owner: 999 }, "owner"], [{ chat: -1007777777 }, "chat"], [{ topic: 43 }, "topic"],
  [{ message: 999 }, "preview_message"], [{ hash: "f".repeat(64) }, "content_changed"],
] as const)("migrated SQLite callback refuses %j without saving an approval or dispatching", async (change, reason) => {
  using f = createApprovalFixture();
  const draft = await f.candidate("selected"); const archive = f.migrate();
  const before = readCoreDrafts(f.dataDir);
  expect(await f.decide(draft, change)).toMatchObject({ status: "refused", reason });
  expect(readCoreDrafts(f.dataDir)).toEqual(before);
  expect(await approvalQueue(await resolveReviewRuntime(f.ports), NOW)).toEqual({ pending: [], wait: null });
  expect(f.effects).toEqual([]);
  for (const row of archive) expect(readFileSync(join(f.dataDir, "drafts", row.filename))).toEqual(row.raw);
});

test("migrated exact callback approval retains owner selection and admits only one original per KST day", async () => {
  using f = createApprovalFixture();
  const first = await f.candidate("first"), second = await f.candidate("second");
  expect(await f.decide(first)).toMatchObject({ status: "approved", duplicate: false });
  expect(await f.decide(second)).toMatchObject({ status: "approved", duplicate: false });
  const before = await f.store.read(), archive = f.migrate();
  expect(await f.store.read()).toEqual(before);
  const runtime = await resolveReviewRuntime(f.ports);
  expect((await approvalQueue(runtime, NOW)).pending).toEqual([first.id, second.id]);
  expect((await dispatchApproved(first.id, f.ports)).outcome.status).toBe("published");
  expect((await dispatchApproved(first.id, f.ports)).outcome.status).toBe("already_published");
  f.clock.now += 2 * 3600_000;
  expect((await dispatchApproved(second.id, f.ports)).outcome).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(f.effects).toEqual(["first"]);
  const midnight = Date.parse("2026-11-09T15:00:00Z");
  expect(dailyPostGate(await f.store.read(), midnight - 1)).toBe("daily_cap_reached");
  expect(dailyPostGate(await f.store.read(), midnight)).toBeNull();
  f.clock.now = midnight;
  expect((await executeApproved(second.id, f.ports)).status).toBe("published");
  expect(f.effects).toEqual(["first", "second"]);
  for (const row of archive) expect(readFileSync(join(f.dataDir, "drafts", row.filename))).toEqual(row.raw);
});

test("changed migrated approval media and runtime owner or route refuse before public submission", async () => {
  using f = createApprovalFixture();
  const draft = await f.candidate("private-photo", true);
  await f.decide(draft); f.migrate();
  const image = draft.ownerReview?.media?.path;
  if (!image) throw new Error("missing private image");
  const original = readFileSync(image);
  writeFileSync(image, "changed selected bytes");
  expect(await executeApproved(draft.id, f.ports)).toMatchObject({ status: "blocked", reason: "media_unverified" });
  writeFileSync(image, original);
  for (const [key, value] of [["SNS_REVIEW_OWNER_ID", "999"], ["SNS_REVIEW_CHAT_ID", "-1007777777"], ["SNS_REVIEW_THREAD_ID", "43"]] as const) {
    const ports: PublishPorts = { ...f.ports, environment: async path => ({ ...await f.ports.environment(path), [key]: value }) };
    expect((await executeApproved(draft.id, ports)).status).toBe("refused");
  }
  expect((await f.store.read()).drafts[0]?.mainAttemptedAt).toBeUndefined();
  expect(f.effects).toEqual([]);
});

test("migrated unknown public intent remains reserved and cannot replay or admit another original", async () => {
  using f = createApprovalFixture();
  const first = await f.candidate("unknown"), second = await f.candidate("next");
  await f.decide(first); await f.decide(second);
  const uncertain: PublishPorts = { ...f.ports, text: async () => ({ publish: async body => { f.effects.push(body); return null; }, close: async () => {} }) };
  expect((await executeApproved(first.id, uncertain)).status).toBe("uncertain");
  const before = await f.store.read(); f.migrate();
  expect(await f.store.read()).toEqual(before);
  expect((await dispatchApproved(first.id, f.ports)).outcome.status).toBe("unresolved");
  expect((await executeApproved(second.id, f.ports)).status).toBe("unresolved");
  expect(dailyPostGate(await f.store.read(), NOW)).toBe("daily_cap_reached");
  expect(f.effects).toEqual(["unknown"]);
});

test("migrated native future reservation consumes its target KST day and never enters immediate publication", async () => {
  using f = createApprovalFixture();
  const candidate = await f.candidate("native", true); await f.decide(candidate);
  const approved = (await f.store.read()).drafts[0], media = approved?.ownerReview?.media;
  if (!approved || !media) throw new Error("missing approved photo");
  const publishAt = NOW + 86_400_000;
  const scheduling: NormalDraft = { ...approved, status: "scheduling", publishChannel: "native-schedule",
    ownerApprovalHash: approved.ownerReview?.approval?.approvalHash, images: [media.path],
    nativeSchedule: { version: 1, attemptedAt: NOW, publishAt } };
  if (!await f.store.lock()) throw new Error("fixture reservation lock busy");
  try { await f.store.save(scheduling, approved); } finally { await f.store.unlock(); }
  f.migrate();
  expect((await f.store.read()).drafts[0]).toEqual(scheduling);
  expect(dailyPostGate(await f.store.read(), NOW)).toBeNull();
  expect(dailyPostGate(await f.store.read(), publishAt)).toBe("daily_cap_reached");
  expect(dailyPostGate(await f.store.read(), Date.parse("2026-11-10T15:00:00Z"))).toBeNull();
  expect(await approvalQueue(await resolveReviewRuntime(f.ports), NOW)).toEqual({ pending: [], wait: null });
  expect((await executeApproved(candidate.id, f.ports)).status).toBe("unresolved");
  expect((await f.store.read()).drafts[0]).toEqual(scheduling);
  expect(f.effects).toEqual([]);
});
