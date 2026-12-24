import { expect, test } from "bun:test";
import { readEnv } from "../../../src/config/env";
import { planNormalPost } from "../../../src/content/normal-posts";
import { serveOnce } from "../../../src/integrations/one-time-media";
import { runApprovedNext } from "../../../src/review/approved-next-cli";
import { runApprovedPublish } from "../../../src/review/approved-publish-cli";
import { executeGraphApproved } from "../../../src/review/graph-publish";
import { readPublishMediaHealth } from "../../../src/review/publish-media-health";
import {
  ACCOUNT, CONTAINER_ID, draftOf, exists, fakeGraph, fakeTelegram, graphTimestamp, graphWorld, HOUR, MEDIA_BASE, MEDIA_ID, nextPorts,
  PERMALINK, post, sha256, T0,
} from "./fixture";

const GRAPH_RUN = ["execute", "--photo-invitation", "--graph"];
const iso = (ms: number): string => new Date(ms).toISOString();

test("the scheduled Graph run publishes the exact approved photo, records an exact receipt and closes the one-time URL", async () => {
  // Given: one owner-approved Eunji photo invitation and a Graph container that needs one more poll.
  const w = await graphWorld(), photo = await w.approvedPhoto("오늘은 스하리 해요"), graph = fakeGraph(w), telegram = fakeTelegram();
  const media = photo.ownerReview?.media;
  if (media === null || media === undefined) throw new Error("missing fixture media");
  // When: the shared approved-post job runs.
  const result = await runApprovedNext(GRAPH_RUN, nextPorts(w, graph, telegram));
  // Then: one container from the one-time URL, one publish, and the exact readback settle the draft.
  expect(result).toEqual({ code: 0, value: { status: "published", draftId: photo.id, id: MEDIA_ID, permalink: PERMALINK,
    publishedAt: iso(T0 + 5000), receipt: "sent" } });
  const [create, publish, ...rest] = graph.writes();
  expect(rest).toEqual([]);
  expect(create?.path).toBe(`/v1.0/${ACCOUNT.id}/threads`);
  expect(Object.fromEntries(create?.params ?? [])).toEqual({ media_type: "IMAGE", text: photo.main, image_url: expect.stringMatching(
    /^https:\/\/media\.example\/media\/once\/[A-Za-z0-9_-]{43}\.png$/) });
  expect(graph.fetched).toEqual([{ status: 200, sha256: media.sha256 }]);
  expect([publish?.path, publish?.params.get("creation_id")]).toEqual([`/v1.0/${ACCOUNT.id}/threads_publish`, CONTAINER_ID]);
  expect(draftOf(await w.store.read(), photo.id)).toMatchObject({ status: "published", publishChannel: "graph", mainId: MEDIA_ID,
    mainPermalink: PERMALINK, mainAttemptedAt: iso(T0), images: [media.path],
    graphDispatch: { version: 1, source: "graph-container", imageSha256: media.sha256, appUserId: ACCOUNT.id, attemptedAt: T0,
      containerId: CONTAINER_ID, mediaId: MEDIA_ID },
    photoReceipt: { source: "threads-graph", id: MEDIA_ID, permalink: PERMALINK, username: ACCOUNT.username, mediaType: "IMAGE",
      takenAt: Date.parse(iso(T0 + 5000)) } });
  expect(telegram.sent).toHaveLength(1);
  // And: the URL Meta used is closed and the stage is gone; the stored receipt answers later runs without any Graph write.
  const imageUrl = new URL(create?.params.get("image_url") ?? MEDIA_BASE);
  expect((await serveOnce(w.stageDir, imageUrl.pathname.split("/").at(-1) ?? "", w.clock.now)).status).toBe(404);
  expect(await exists(w.stageDir)).toBe(false);
  expect(await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch })).toEqual({ status: "already_published", draftId: photo.id,
    id: MEDIA_ID, permalink: PERMALINK, publishedAt: iso(T0 + 5000) });
  expect(graph.writes()).toHaveLength(2);
});

test("a container ERROR before threads_publish settles as a known no-effect refusal that never blocks or repeats", async () => {
  // Given: Meta rejects the created container.
  const w = await graphWorld(), photo = await w.approvedPhoto("퇴근길 반하리 해요"), graph = fakeGraph(w, { statuses: ["ERROR"] });
  // When: the approved Graph execution runs.
  const outcome = await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch });
  // Then: nothing is published, the refusal is recorded, and the store holds no unresolved intent.
  expect(outcome).toEqual({ status: "refused", draftId: photo.id, reason: "graph_container_error" });
  expect(graph.writes().map(call => call.path)).toEqual([`/v1.0/${ACCOUNT.id}/threads`]);
  const stored = draftOf(await w.store.read(), photo.id);
  expect(stored).toMatchObject({ status: "publishing", publishChannel: "graph",
    graphDispatch: { containerId: CONTAINER_ID, refusal: "graph_container_error" } });
  expect(stored["graphDispatch"]).not.toHaveProperty("mediaId");
  expect(planNormalPost(await w.store.read(), "eunji").status).toBe("planned");
  expect(await exists(w.stageDir)).toBe(false);
  expect(await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch })).toEqual(outcome);
  expect(graph.writes()).toHaveLength(1);
});

test("a lost publish response stays unresolved, is never sent again, and blocks later approved runs", async () => {
  // Given: Meta created the post but the publish response never arrived.
  const w = await graphWorld(), photo = await w.approvedPhoto("주말 스하리 열어요"), graph = fakeGraph(w, { publish: "lost" });
  expect(await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch })).toEqual({ status: "uncertain", draftId: photo.id });
  expect(await exists(w.stageDir)).toBe(false);
  await w.approvedPhoto("다음날 반하리 해요");
  // When: the scheduled job runs again the same day and the next day with another approval waiting.
  const sameDay = await runApprovedNext(GRAPH_RUN, nextPorts(w, graph));
  w.clock.now += 24 * HOUR;
  const nextDay = await runApprovedNext(GRAPH_RUN, nextPorts(w, graph));
  // Then: both stop on the unresolved intent and threads_publish was sent exactly once.
  const blocked = { code: 1, value: { status: "unresolved", draftId: photo.id } } as const;
  expect([sameDay, nextDay]).toEqual([blocked, blocked]);
  expect(graph.writes().filter(call => call.path.endsWith("/threads_publish"))).toHaveLength(1);
  expect(draftOf(await w.store.read(), photo.id)).toMatchObject({ status: "publishing", graphDispatch: { containerId: CONTAINER_ID } });
});

test("read-only reconciliation settles a lost Graph publication only on the exact own post", async () => {
  // Given: an unresolved Graph attempt whose publish response was lost.
  const w = await graphWorld(), photo = await w.approvedPhoto("오늘 밤 스하리 해요"), graph = fakeGraph(w, { publish: "lost" });
  await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch });
  const exact = graph.state.created;
  if (exact === null) throw new Error("missing created post");
  const at = Date.parse(iso(T0)), nearMisses = [
    post({ id: "9000000001", text: photo.main, timestamp: graphTimestamp(at + 1000), media_type: "TEXT_POST" }),
    post({ id: "9000000006", text: photo.main, timestamp: graphTimestamp(at + 1000), media_type: "TEXT" }),
    post({ id: "9000000002", text: "다른 글이에요", timestamp: graphTimestamp(at + 1000) }),
    post({ id: "9000000003", text: photo.main, timestamp: graphTimestamp(at + 1000), username: "someone_else",
      permalink: "https://www.threads.net/@someone_else/post/OTHER" }),
    post({ id: "9000000004", text: photo.main, timestamp: graphTimestamp(at - 60_000) }),
  ];
  const reconcile = () => runApprovedPublish(["reconcile", photo.id], { ...w.ports, publishTransport: "web-api", fetch: graph.fetch });
  const unresolved = { code: 1, value: { status: "unresolved", draftId: photo.id } } as const;
  // When/Then: near misses and an ambiguous duplicate settle nothing.
  graph.state.ownPosts = nearMisses;
  expect(await reconcile()).toEqual(unresolved);
  graph.state.ownPosts = [exact, { ...exact, id: "9000000005", permalink: "https://www.threads.net/@demo_acct/post/DUP" }, ...nearMisses];
  expect(await reconcile()).toEqual(unresolved);
  expect(draftOf(await w.store.read(), photo.id).status).toBe("publishing");
  // When/Then: exactly one matching own original settles the stored receipt without another write.
  graph.state.ownPosts = [exact, ...nearMisses];
  expect(await reconcile()).toEqual({ code: 0, value: { status: "published", draftId: photo.id, id: MEDIA_ID, permalink: PERMALINK,
    publishedAt: iso(w.clock.now) } });
  expect(draftOf(await w.store.read(), photo.id)).toMatchObject({ status: "published", mainId: MEDIA_ID,
    graphDispatch: { containerId: CONTAINER_ID, mediaId: MEDIA_ID } });
  expect((await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch })).status).toBe("already_published");
  expect(graph.writes().filter(call => call.path.endsWith("/threads_publish"))).toHaveLength(1);
});

test.each([
  ["a rate limit", () => new Response(JSON.stringify({ error: { code: 4 } }), { status: 429, headers: { "retry-after": "120" } }),
    "graph_rate_limit", { SNS_GRAPH_RETRY_AT: String(T0 + 120_000) }, { status: "wait", retryAt: T0 + 120_000 }],
  ["the 2207051 restriction", () => new Response(JSON.stringify({ error: { code: 10, error_subcode: 2207051 } }), { status: 400 }),
    "graph_restricted", { SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_2207051" },
    { status: "paused", reason: "meta_activity_restriction_2207051" }],
] as const)("%s on container creation records the provider hold and stops the next run before any request", async (_name, create, reason, held, next) => {
  // Given: Graph refuses the container creation.
  const w = await graphWorld(), photo = await w.approvedPhoto("저녁 스하리 해요"), graph = fakeGraph(w, { create });
  // When: the approved Graph execution runs, then the scheduled job runs again.
  const outcome = await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch });
  const requests = graph.calls.length;
  const again = await runApprovedNext(GRAPH_RUN, nextPorts(w, graph));
  // Then: a known no-effect refusal, the hold in the trusted runtime, untouched web deadlines and no further Graph request.
  expect(outcome).toEqual({ status: "refused", draftId: photo.id, reason });
  const env = await readEnv(w.envPath);
  expect(env).toMatchObject(held);
  expect(env).not.toHaveProperty("SNS_ENGAGEMENT_RETRY_AT");
  expect(env).not.toHaveProperty("SNS_WEB_RETRY_AT");
  expect(again).toEqual({ code: 1, value: next });
  expect(graph.calls.length).toBe(requests);
  expect(await exists(w.stageDir)).toBe(false);
});

test.each([
  ["a web-session wait", "published", { SNS_ENGAGEMENT_RETRY_AT: String(T0 + HOUR), SNS_WEB_RETRY_AT: String(T0 + HOUR) }],
  ["a Graph wait", "wait", { SNS_GRAPH_RETRY_AT: String(T0 + HOUR) }],
  ["the recorded API-access block", "paused", { SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" }],
] as const)("%s in the trusted runtime gives the Graph run status %s", async (_name, status, hold) => {
  // Given: a provider hold recorded in the trusted runtime file.
  const w = await graphWorld();
  await w.approvedPhoto("밤 산책 반하리 해요");
  await Bun.write(w.envPath, (await Bun.file(w.envPath).text()) + Object.entries(hold).map(([key, value]) => `${key}=${value}\n`).join(""));
  const graph = fakeGraph(w);
  // When: the scheduled Graph run starts.
  const result = await runApprovedNext(GRAPH_RUN, nextPorts(w, graph));
  // Then: web waits never hold Graph, while Graph waits and write pauses stop it before any request.
  expect(result.value.status).toBe(status);
  expect(graph.writes().length).toBe(status === "published" ? 2 : 0);
});

test("media_unavailable records consecutive publish-media blocks and a served check restores healthy state", async () => {
  const w = await graphWorld(), photo = await w.approvedPhoto("터널 상태 점검해요"), graph = fakeGraph(w);
  let mediaDown = true;
  const fetchPort = async (request: Request): Promise<Response> =>
    mediaDown && new URL(request.url).origin === MEDIA_BASE
      ? new Response("origin error", { status: 530 })
      : graph.fetch(request);

  expect(await executeGraphApproved(photo.id, { ...w.ports, fetch: fetchPort })).toEqual({
    status: "blocked", draftId: photo.id, reason: "media_unavailable",
  });
  const first = await readPublishMediaHealth(w.dataDir, ACCOUNT.id);
  expect(first).toMatchObject({ version: 1, accountId: ACCOUNT.id, status: "blocked", reason: "media_unavailable", count: 1 });

  expect(await executeGraphApproved(photo.id, { ...w.ports, fetch: fetchPort })).toEqual({
    status: "blocked", draftId: photo.id, reason: "media_unavailable",
  });
  const second = await readPublishMediaHealth(w.dataDir, ACCOUNT.id);
  expect(second).toMatchObject({ version: 1, accountId: ACCOUNT.id, status: "blocked", reason: "media_unavailable",
    since: first?.status === "blocked" ? first.since : -1, count: 2 });

  mediaDown = false;
  expect((await executeGraphApproved(photo.id, { ...w.ports, fetch: fetchPort })).status).toBe("published");
  expect(await readPublishMediaHealth(w.dataDir, ACCOUNT.id)).toMatchObject({
    version: 1, accountId: ACCOUNT.id, status: "healthy",
  });
});
