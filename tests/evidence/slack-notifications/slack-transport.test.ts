import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ReviewTelegramTransport } from "../../../src/review/review-telegram";
import { sendPrivateText, sendReviewPreview } from "../../../src/review/review-telegram";
import type { ReviewSlackConfig } from "../../../src/review/slack";
import {
  openSlackSocketUrl,
  postSlackEphemeral,
  sendSlackPreview,
  sendSlackText,
  updateSlackMessageStatus,
  verifySlackBot,
  verifySlackTarget,
} from "../../../src/review/slack";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const SLACK_TOKEN = ["xoxb", "1234567890", "1234567890", "abcdefghijklmnopqrstuv"].join("-");
const SLACK_APP = ["xapp", "1", "A0123456789", "1234567890123", "abcdef1234567890abcdef"].join("-");
const CHANNEL = "C0123456789";
const BOT_USER = "U0123456789";
const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
const HASH = "a".repeat(64);
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempDir(root);
});

const slackConfig = (over: Partial<ReviewSlackConfig> = {}): ReviewSlackConfig => ({
  provider: "slack",
  token: SLACK_TOKEN,
  expectedBotUser: BOT_USER,
  channelId: CHANNEL,
  chatId: CHANNEL,
  threadId: null,
  appToken: SLACK_APP,
  ...over,
});

type RecordedCall = {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
};

function fakeSlackFetch(
  handler?: (call: RecordedCall, count: number) => Response | Promise<Response> | null,
): { readonly calls: RecordedCall[]; readonly transport: ReviewTelegramTransport } {
  const calls: RecordedCall[] = [];
  let seq = 0;
  let uploadSeq = 0;
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const rawHeaders = new Headers(init.headers);
    const headers: Record<string, string> = {};
    rawHeaders.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    let bodyText = "";
    if (typeof init.body === "string") bodyText = init.body;
    else if (init.body instanceof Uint8Array) bodyText = `[bytes:${init.body.byteLength}]`;
    const call: RecordedCall = { url, method: init.method ?? "GET", headers, body: bodyText };
    calls.push(call);
    const custom = await handler?.(call, calls.length);
    if (custom !== undefined && custom !== null) return custom;

    const parsed = new URL(url);
    if (parsed.hostname === "files.slack.com") return new Response("OK", { status: 200 });
    const apiMethod = parsed.pathname.split("/").pop();
    if (apiMethod === "auth.test") {
      return Response.json({ ok: true, user_id: BOT_USER, bot_id: "B0123456789", user: "sns_review_bot" });
    }
    if (apiMethod === "conversations.info") {
      return Response.json({ ok: true, channel: { id: CHANNEL, is_im: false, is_mpim: false, is_archived: false, is_member: true } });
    }
    if (apiMethod === "files.getUploadURLExternal") {
      uploadSeq++;
      return Response.json({ ok: true, file_id: `F00${uploadSeq}`, upload_url: `https://files.slack.com/upload/v1/mock-${uploadSeq}` });
    }
    if (apiMethod === "files.completeUploadExternal") {
      const req = JSON.parse(bodyText) as { files?: { id: string }[] };
      const reqFiles = req.files ?? [{ id: "F001" }];
      return Response.json({
        ok: true,
        files: reqFiles.map((file, index) => ({
          id: file.id,
          ...(index === 0 ? { shares: { private: { [CHANNEL]: [{ ts: `1793100${String(++seq).padStart(3, "0")}.123456` }] } } } : {}),
        })),
      });
    }
    if (apiMethod === "chat.postMessage" || apiMethod === "chat.postEphemeral" || apiMethod === "chat.update") {
      return Response.json({ ok: true, channel: CHANNEL, ts: `1793100${String(++seq).padStart(3, "0")}.654321` });
    }
    if (apiMethod === "apps.connections.open") {
      return Response.json({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=abc" });
    }
    return Response.json({ ok: false, error: "unknown_method" }, { status: 400 });
  };
  return { calls, transport: { fetch, timeoutMs: 1_000 } };
}

describe("slack Web API transport", () => {
  test("verifies bot identity, GET conversations.info query string, and membership/privacy rejections", async () => {
    const ok = fakeSlackFetch();
    const bot = await verifySlackBot(slackConfig(), ok.transport);
    expect(bot).toEqual({ kind: "done", bot: { id: BOT_USER, username: "sns_review_bot" } });
    const target = await verifySlackTarget(slackConfig(), ok.transport);
    expect(target).toEqual({ kind: "verified" });
    const infoCall = ok.calls.find(c => c.url.includes("conversations.info"));
    expect(infoCall?.method).toBe("GET");
    expect(infoCall?.url).toContain(`channel=${CHANNEL}`);
    expect(infoCall?.headers["authorization"]).toBe(`Bearer ${SLACK_TOKEN}`);

    const wrongBot = fakeSlackFetch(call =>
      call.url.endsWith("auth.test") ? Response.json({ ok: true, user_id: "U9999999999", bot_id: "B999", user: "other" }) : null);
    expect(await verifySlackBot(slackConfig(), wrongBot.transport)).toEqual({ kind: "rejected", reason: "bot", phase: "verify" });

    const dmChannel = fakeSlackFetch(call =>
      call.url.includes("conversations.info")
        ? Response.json({ ok: true, channel: { id: CHANNEL, is_im: true, is_mpim: false, is_archived: false, is_member: true } })
        : null);
    expect(await verifySlackTarget(slackConfig(), dmChannel.transport)).toEqual({ kind: "rejected", reason: "privacy", phase: "verify" });

    const notMember = fakeSlackFetch(call =>
      call.url.includes("conversations.info")
        ? Response.json({ ok: true, channel: { id: CHANNEL, is_im: false, is_mpim: false, is_archived: false, is_member: false } })
        : null);
    expect(await verifySlackTarget(slackConfig(), notMember.transport)).toEqual({ kind: "rejected", reason: "chat", phase: "verify" });
  });

  test("sendSlackText and dispatcher sendPrivateText convert HTML links and post Block Kit", async () => {
    const mock = fakeSlackFetch();
    const res = await sendPrivateText(
      slackConfig(),
      { id: "report-1", text: `<b>결과</b>: <a href="https://threads.com/@eunji">프로필</a>`, html: true },
      mock.transport,
    );
    expect(res.kind).toBe("sent");
    if (res.kind === "sent") {
      expect(res.method).toBe("chat.postMessage");
      expect(res.chatId).toBe(CHANNEL);
      expect(typeof res.messageId).toBe("string");
    }
    const post = mock.calls.find(c => c.url.endsWith("chat.postMessage"));
    const body = JSON.parse(post!.body);
    expect(body.channel).toBe(CHANNEL);
    expect(body.text).toBe("결과: 프로필");
    expect(body.blocks[0].text.type).toBe("mrkdwn");
    expect(body.blocks[0].text.text).toContain("<https://threads.com/@eunji|프로필>");
  });

  test("scheduled deal previews use form-encoded uploads and omit authorization on the presigned POST", async () => {
    const root = await createTempDir("slack-deal-preview-");
    roots.push(root);
    const path = join(root, "deal.jpg");
    await Bun.write(path, FAKE_JPEG);
    const media = { path, sha256: createHash("sha256").update(FAKE_JPEG).digest("hex"), mime: "image/jpeg" as const };
    const preview = {
      id: "review-eunji-2026-11-25-cccccccccccc", persona: "eunji", main: "광고 · 생수 24개 12000원", contentHash: HASH,
      media, slides: [media, media, media], deal: true, automatic: true, dealPublishHour: 12, buttons: true, at: "2026-11-25T11:15:00+09:00",
    } as const;
    const mock = fakeSlackFetch();
    const res = await sendReviewPreview(slackConfig(), preview, mock.transport);
    expect(res).toMatchObject({ kind: "sent", previewId: preview.id, contentHash: preview.contentHash });
    const anchors = mock.calls.filter(call => call.url.endsWith("chat.postMessage"));
    expect(anchors).toHaveLength(1);
    expect(anchors[0]!.body).toContain("12:00 KST");
    expect(anchors[0]!.body).toContain("거절");
    const getUrl = mock.calls.find(c => c.url.endsWith("files.getUploadURLExternal"));
    expect(getUrl?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(getUrl?.body ?? "").get("filename")).toBe("slide1.jpg");

    const presigned = mock.calls.find(c => c.url.startsWith("https://files.slack.com/upload"));
    expect(presigned?.method).toBe("POST");
    expect(presigned?.headers["authorization"]).toBeUndefined();
    expect(presigned?.body).toBe(`[bytes:${FAKE_JPEG.byteLength}]`);

    const unsafeHost = fakeSlackFetch(call =>
      call.url.endsWith("files.getUploadURLExternal")
        ? Response.json({ ok: true, file_id: "F1", upload_url: "https://evil.example.com/upload" })
        : null);
    expect(await sendReviewPreview(slackConfig(), preview, unsafeHost.transport))
      .toEqual({ kind: "uncertain", reason: "malformed_response", phase: "send" });
    expect(unsafeHost.calls.some(call => call.url.includes("evil.example.com"))).toBe(false);
  });

  test("sendSlackPreview handles photo/card/deal/webtoon/daily previews and distinguishes pre- vs post-complete failures", async () => {
    const root = await createTempDir("slack-preview-");
    roots.push(root);
    const imgPath = join(root, "card1.jpg");
    await Bun.write(imgPath, FAKE_JPEG);
    const sha256 = createHash("sha256").update(FAKE_JPEG).digest("hex");
    const slide = { path: imgPath, sha256, mime: "image/jpeg" as const };

    const dailyId = "review-eunji-2026-11-25-aaaaaaaaaaaa";
    const dailyMock = fakeSlackFetch();
    const dailyRes = await sendReviewPreview(
      slackConfig(),
      { id: dailyId, persona: "eunji", main: "오늘 출근길 커피 한 잔", contentHash: HASH, media: slide, buttons: true, automatic: true, daily: true },
      dailyMock.transport,
    );
    expect(dailyRes.kind).toBe("sent");
    const dailyPost = JSON.parse(dailyMock.calls.find(c => c.url.endsWith("chat.postMessage"))!.body);
    const dailyActions = dailyPost.blocks.find((b: { type: string }) => b.type === "actions");
    expect(dailyActions.elements.length).toBe(1);
    expect(dailyActions.elements[0].style).toBe("danger");

    const cardId = "review-eunji-2026-11-25-bbbbbbbbbbbb";
    const cardMock = fakeSlackFetch();
    const cardRes = await sendSlackPreview(
      slackConfig(),
      { id: cardId, persona: "eunji", main: "카드뉴스 본문", contentHash: HASH, media: slide, slides: [slide, slide, slide, slide, slide], buttons: true, automatic: true, candidate: { day: "2026-11-25", number: 1, total: 3, tick: 1764036000000, articles: [] } },
      cardMock.transport,
    );
    expect(cardRes.kind).toBe("sent");
    const cardPost = JSON.parse(cardMock.calls.find(c => c.url.endsWith("chat.postMessage"))!.body);
    const completeCall = JSON.parse(cardMock.calls.find(c => c.url.endsWith("files.completeUploadExternal"))!.body);
    expect(completeCall.initial_comment).toBe("🖼️ 카드뉴스 1/3 (5장) · 카드뉴스 본문");
    const actionTexts = cardPost.blocks
      .filter((b: { type: string }) => b.type === "actions")
      .flatMap((b: { elements: { text: { text: string } }[] }) => b.elements.map(e => e.text.text));
    expect(actionTexts).toEqual(["거절", "새 카드뉴스 만들기"]);
    expect(cardPost.blocks[0].type).toBe("header");

    const rateLimited = fakeSlackFetch(call =>
      call.url.endsWith("files.getUploadURLExternal")
        ? new Response(JSON.stringify({ ok: false }), { status: 429, headers: { "retry-after": "15" } })
        : null);
    expect(await sendSlackPreview(
      slackConfig(),
      { id: "review-eunji-2026-11-25-cccccccccccc", persona: "eunji", main: "일부 실패 테스트", contentHash: HASH, media: slide, buttons: true },
      rateLimited.transport,
    )).toEqual({ kind: "wait", retryAfterSeconds: 15, phase: "send" });

    const midFail = fakeSlackFetch(call =>
      call.url.endsWith("chat.postMessage")
        ? Response.json({ ok: false, error: "internal_error" }, { status: 500 })
        : null);
    expect(await sendSlackPreview(
      slackConfig(),
      { id: "review-eunji-2026-11-25-dddddddddddd", persona: "eunji", main: "중간 실패", contentHash: HASH, media: slide, buttons: true },
      midFail.transport,
    )).toEqual({ kind: "uncertain", reason: "receipt_mismatch", phase: "send" });
  });

  test("postSlackEphemeral, updateSlackMessageStatus, and openSlackSocketUrl call expected endpoints", async () => {
    const mock = fakeSlackFetch();
    expect(await postSlackEphemeral(slackConfig(), { userId: "U9876543210", text: "승인됨" }, mock.transport)).toEqual({ kind: "done" });
    expect(await updateSlackMessageStatus(slackConfig(), {
      ts: "1793100001.123456",
      text: "본문",
      label: "승인됨 · 게시 대기",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "📷 [일상글] 검토", emoji: true } },
        { type: "section", text: { type: "mrkdwn", text: "유지될 카드 본문" } },
        { type: "actions", elements: [] },
      ],
    }, mock.transport)).toEqual({ kind: "done" });
    const updateBody = JSON.parse(mock.calls.find(c => c.url.endsWith("chat.update"))!.body);
    expect(updateBody.blocks.map((b: { type: string }) => b.type)).toEqual(["header", "section", "context"]);
    expect(updateBody.blocks[2].elements[0].text).toBe("✅ *승인됨 · 게시 대기*");

    const fieldMock = fakeSlackFetch();
    expect(await updateSlackMessageStatus(slackConfig(), {
      ts: "1793100001.123456",
      text: "본문",
      label: "승인됨 · 게시 대기",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "📰 카드뉴스 · 게시 전에 확인해 주세요", emoji: true } },
        { type: "section", fields: [{ type: "mrkdwn", text: "*상태*\n👀 *미리보기*" }, { type: "mrkdwn", text: "*계정*\n은지" }] },
        { type: "actions", elements: [] },
        { type: "context", elements: [{ type: "mrkdwn", text: "🕒 12/06 18:49" }] },
      ],
    }, fieldMock.transport)).toEqual({ kind: "done" });
    const fieldUpdateBody = JSON.parse(fieldMock.calls.find(c => c.url.endsWith("chat.update"))!.body);
    expect(fieldUpdateBody.blocks.map((b: { type: string }) => b.type)).toEqual(["header", "section", "context"]);
    expect(fieldUpdateBody.blocks[1].fields[0].text).toBe("*상태*\n✅ *승인됨 · 게시 대기*");
    expect(await openSlackSocketUrl(SLACK_APP, mock.transport)).toEqual({ kind: "ok", url: "wss://wss-primary.slack.com/link/?ticket=abc" });

    const socketCall = mock.calls.find(c => c.url.endsWith("apps.connections.open"));
    expect(socketCall?.headers["authorization"]).toBe(`Bearer ${SLACK_APP}`);
    expect(await openSlackSocketUrl("bad-token", mock.transport)).toEqual({ kind: "rejected", reason: "config", phase: "verify" });
  });
});
