import { expect, onTestFinished, test } from "bun:test";
import type { NormalDraft } from "../../../src/content/normal-posts";
import type { ThreadsHttpResult, ThreadsPost } from "../../../src/integrations/threads-http";
import type { ThreadsWebhookReceipt } from "../../../src/integrations/threads-webhook-inbox";
import { appendNotices, ownNoticeChanges, readNotices, resolveNotice } from "../../../src/engagement/threads-notices";
import type { NoticeChange, NoticeReader, ThreadsNotice } from "../../../src/engagement/threads-notices";
import { draftEvent, noticeEvents } from "../../../src/reporting/activity-report-events";
import type { ReporterAccount } from "../../../src/reporting/activity-report";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", MEDIA = "18000000000000001", CAPTION = "퇴근길에 본 노을";
const PUBLISH_AT = Date.UTC(2026, 10, 3, 15, 50), NOW = PUBLISH_AT + 60_000;
const PERMALINK = "https://www.threads.com/@" + OWNER + "/post/FixturePost11";
const draft: NormalDraft = { id: "review-eunji-2026-11-03-fd30e91b2b3d", createdAt: "2026-11-03T10:00:00.000Z", kind: "normal",
  main: CAPTION, reply: "", links: [], images: ["review-assets/a.png"], status: "scheduled",
  nativeSchedule: { version: 1, publishAt: PUBLISH_AT, attemptedAt: PUBLISH_AT - 3_600_000 } };
const post = (extra: Partial<ThreadsPost> = {}): ThreadsPost => ({ id: MEDIA, username: OWNER, text: CAPTION, media_type: "IMAGE",
  permalink: PERMALINK, timestamp: "2026-11-03T15:49:59+0000", ...extra });
const published: ThreadsNotice = { kind: "published", mediaId: MEDIA, permalink: PERMALINK, publishedAt: Date.UTC(2026, 10, 3, 15, 49, 59),
  verifiedAt: NOW, draftId: draft.id };

async function decide(change: NoticeChange, result: ThreadsHttpResult<ThreadsPost>, notices: readonly ThreadsNotice[] = []) {
  const calls: string[] = [];
  const reader: NoticeReader = { post: async id => { calls.push(id); return result; } };
  return { ...await resolveNotice(change, { reader, owner: OWNER, drafts: [draft], notices, now: NOW }), calls };
}

test("a publish notice confirms the one matching scheduled draft only from the official read", async () => {
  // Given/When: the official read of the notified media matches the scheduled draft, or differs in one decisive fact.
  const confirmed = await decide({ field: "publish", id: MEDIA }, { status: "ok", value: post() });
  const differing = await Promise.all([post({ text: "다른 글" }), post({ timestamp: "2026-11-03T17:00:00+0000" }),
    post({ media_type: "TEXT_POST" }), post({ username: "someone" })].map(value => decide({ field: "publish", id: MEDIA }, { status: "ok", value })));
  const limited = await decide({ field: "publish", id: MEDIA }, { status: "api_error", httpStatus: 429, apiCode: 4, apiSubcode: null });
  // Then: only the exact match records a publication; a mismatch is ignored and a provider wait stays pending.
  expect(confirmed).toEqual({ outcome: "recorded", notice: published, calls: [MEDIA] });
  expect(differing.map(item => item.outcome)).toEqual(["ignored", "ignored", "ignored", "ignored"]);
  expect(limited.outcome).toBe("pending");
});

test("a delete notice is confirmed only by a not-found read, keeps the draft link and retries a transient failure", async () => {
  const deletedAt = Date.UTC(2026, 10, 3, 16, 0);
  // When: the media is gone, still readable, or the read fails transiently.
  const gone = await decide({ field: "delete", id: MEDIA, deletedAt }, { status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: 33 }, [published]);
  const present = await decide({ field: "delete", id: MEDIA, deletedAt }, { status: "ok", value: post() }, [published]);
  const offline = await decide({ field: "delete", id: MEDIA, deletedAt }, { status: "network" }, [published]);
  // Then.
  expect(gone).toEqual({ outcome: "recorded", calls: [MEDIA],
    notice: { kind: "deleted", mediaId: MEDIA, deletedAt, verifiedAt: NOW, draftId: draft.id } });
  expect([present.outcome, offline.outcome]).toEqual(["ignored", "pending"]);
});

test("delete notices remain pending when a read does not prove absence", async () => {
  const failures: ThreadsHttpResult<ThreadsPost>[] = [
    { status: "missing_data" },
    { status: "invalid_input" },
    { status: "api_error", httpStatus: 400, apiCode: 190, apiSubcode: null },
    { status: "api_error", httpStatus: 403, apiCode: 10, apiSubcode: null },
    { status: "api_error", httpStatus: 503, apiCode: 100, apiSubcode: 33 },
    { status: "api_error", httpStatus: 403, apiCode: 100, apiSubcode: 33 },
    { status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: 33, retryAt: NOW + 60_000 },
  ];
  const results = await Promise.all(failures.map(result => decide({ field: "delete", id: MEDIA }, result)));
  expect(results.map(result => result.outcome)).toEqual(["pending", "pending", "pending", "pending", "pending", "pending", "pending"]);
});

test("a notice is recorded once per media and a repeat is ignored without another read", async () => {
  const dir = await createTempDir("threads-notices-");
  onTestFinished(() => removeTempDir(dir));
  await appendNotices(dir, "70007", [published]);
  await appendNotices(dir, "70007", [{ ...published, verifiedAt: NOW + 1 }]);
  expect(await readNotices(dir, "70007")).toEqual([published]);
  expect(await decide({ field: "publish", id: MEDIA }, { status: "ok", value: post() }, [published])).toEqual({ outcome: "ignored", calls: [] });
});

test("publish notices skip official reads when no unconfirmed scheduled draft exists, while delete notices still verify", async () => {
  const otherMedia = "18000000000000099";
  const calls: string[] = [];
  const reader: NoticeReader = {
    post: async id => {
      calls.push(id);
      return { status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: 33 };
    },
  };
  // When no scheduled drafts exist, or the only scheduled draft is already confirmed in the notice ledger:
  const emptyStore = await resolveNotice({ field: "publish", id: otherMedia }, { reader, owner: OWNER, drafts: [], notices: [], now: NOW });
  const retiredScheduled = await resolveNotice({ field: "publish", id: otherMedia }, { reader, owner: OWNER, drafts: [draft], notices: [published], now: NOW });
  expect([emptyStore, retiredScheduled]).toEqual([{ outcome: "ignored" }, { outcome: "ignored" }]);
  expect(calls).toEqual([]);

  // Delete notices still require an official not-found read even when no unconfirmed scheduled draft exists.
  const deletedAt = Date.UTC(2026, 10, 3, 16, 0);
  const deleted = await resolveNotice({ field: "delete", id: MEDIA, deletedAt }, { reader, owner: OWNER, drafts: [draft], notices: [published], now: NOW });
  expect(deleted).toEqual({
    outcome: "recorded",
    notice: { kind: "deleted", mediaId: MEDIA, deletedAt, verifiedAt: NOW, draftId: draft.id },
  });
  expect(calls).toEqual([MEDIA]);
});

test("only the owner's publish and delete changes are read from a live array payload", () => {
  const receipt: ThreadsWebhookReceipt = { version: 1, id: "a".repeat(64), receivedAt: NOW, payload: { app_id: "1", topic: "moderate",
    target_id: MEDIA, time: 1, subscription_id: "2", values: [
      { field: "delete", value: { id: MEDIA, username: OWNER, deleted_at: "2026-11-03T16:00:00+0000" } },
      { field: "delete", value: { id: "18000000000000002", username: "someone" } },
      { field: "replies", value: { id: "18000000000000003", username: OWNER } }] } };
  expect(ownNoticeChanges(receipt, OWNER)).toEqual([{ field: "delete", id: MEDIA, deletedAt: Date.UTC(2026, 10, 3, 16, 0) }]);
});

test("the report shows a confirmed native publication and each confirmed deletion", () => {
  const account: ReporterAccount = { persona: "eunji", dataDir: "/unused", namespace: "app", accountId: "70007", username: OWNER };
  const view = { id: draft.id, kind: "community" as const, createdAt: draft.createdAt, status: "scheduled", main: CAPTION, images: 1,
    nativeSchedule: draft.nativeSchedule };
  const deleted: ThreadsNotice = { kind: "deleted", mediaId: MEDIA, deletedAt: PUBLISH_AT + 600_000, verifiedAt: NOW, draftId: draft.id };
  expect(draftEvent(account, view, [published])).toMatchObject({ key: "eunji:post:" + draft.id + ":published", topic: "게시기록",
    at: published.publishedAt, facts: { state: "published", postId: MEDIA, permalink: PERMALINK } });
  expect(draftEvent(account, view)?.key).toBe("eunji:post:" + draft.id + ":scheduled");
  expect(noticeEvents(account, [published, deleted]).map(event => [event.key, event.topic, event.facts.state, event.facts.draft]))
    .toEqual([["eunji:notice:" + MEDIA + ":deleted", "게시기록", "deleted", draft.id]]);
});
