import { expect, test } from "bun:test";
import { executeApproved, planApproved } from "../../../src/review/review-publish";
import { dispatchApproved } from "../../../src/review/approved-dispatch";
import { runApprovedPublish } from "../../../src/review/approved-publish-cli";
import { cardWorld, carouselNetwork } from "./review-fixture";

test("exact owner approval is required before every carousel transport call", async () => {
  const world = await cardWorld(false), network = carouselNetwork(world);
  expect(await executeApproved(world.draft.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch }))
    .toEqual({ status: "refused", reason: "no_approval" });
  expect(network.writes).toHaveLength(0);
});
test("callback publisher sends ordered children and one carousel then never replays", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  const ports = { ...world.ports, publishTransport: "web-api" as const, fetch: network.fetch };
  const result = await dispatchApproved(world.draft.id, ports);
  expect(result.outcome.status).toBe("published");
  expect(network.fetched).toEqual(world.slides.map(slide => slide.sha256));
  expect(network.writes).toHaveLength(7);
  expect(network.writes.at(-1)!.path).toEndWith("/threads_publish");
  const again = await dispatchApproved(world.draft.id, ports);
  expect(again.outcome.status).toBe("already_published");
  expect(network.writes).toHaveLength(7);
  const saved = (await world.store.read()).drafts[0]!;
  expect(saved.images).toHaveLength(5);
  expect(saved.graphDispatch?.imageSha256s).toEqual(world.slides.map(slide => slide.sha256));
});
test("lost carousel publish response retains durable uncertainty and never replays", async () => {
  const world = await cardWorld(), network = carouselNetwork(world, true);
  const ports = { ...world.ports, publishTransport: "web-api" as const, fetch: network.fetch };
  expect((await executeApproved(world.draft.id, ports)).status).toBe("uncertain");
  expect((await executeApproved(world.draft.id, ports)).status).toBe("unresolved");
  expect((await runApprovedPublish(["reconcile", world.draft.id], ports)).value.status).toBe("unresolved");
  expect(network.writes).toHaveLength(7);
});
test("a fresh owner-approved card publishes immediately without the former 17:00 window delay", async () => {
  const world = await cardWorld(true, "cpa", Date.UTC(2026, 9, 31, 2)), network = carouselNetwork(world);
  const ports = { ...world.ports, publishTransport: "web-api" as const, fetch: network.fetch };
  expect((await executeApproved(world.draft.id, ports)).status).toBe("published");
  expect(network.writes.filter(write => write.path.endsWith("/threads_publish"))).toHaveLength(1);
});
test("existing original publication shares the KST daily cap", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  const old = await world.approvedPhoto("previous original");
  const attempted = { ...old, status: "publishing" as const, publishChannel: "web-api", images: [old.ownerReview!.media!.path],
    mainAttemptedAt: new Date(world.clock.now).toISOString(), ownerApprovalHash: old.ownerReview!.approval!.approvalHash };
  // A confirmed text original from the legacy store also consumes the same daily slot.
  const prior = { id: "prior-original", createdAt: old.createdAt, kind: "normal" as const, persona: "eunji" as const,
    main: "owner-authored original", reply: "", images: [], links: [], status: "published" as const,
    publishedAt: attempted.mainAttemptedAt };
  await world.store.lock();
  try { await world.store.save(prior); } finally { await world.store.unlock(); }
  expect(await executeApproved(world.draft.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch }))
    .toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(network.writes).toHaveLength(0);
});
test("every slide is hash checked, including slides after the cover", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  await Bun.write(world.slides[4]!.path, "changed");
  const ports = { ...world.ports, publishTransport: "web-api" as const, fetch: network.fetch };
  expect((await planApproved(world.draft.id, ports)).status).toBe("blocked");
  expect((await executeApproved(world.draft.id, ports)).status).toBe("blocked");
  expect(network.writes).toHaveLength(0);
});
test("a carousel preparation that crosses the candidate's 01:00 expiry cannot publish", async () => {
  const world = await cardWorld(), network = carouselNetwork(world);
  world.clock.now = Date.UTC(2026, 9, 31, 15, 59);
  const fetch = async (request: Request) => {
    const response = await network.fetch(request);
    if (request.method === "GET" && new URL(request.url).pathname === "/v1.0/7000000006")
      world.clock.now = Date.UTC(2026, 9, 31, 16);
    return response;
  };
  expect(await executeApproved(world.draft.id, { ...world.ports, publishTransport: "web-api", fetch }))
    .toMatchObject({ status: "refused", reason: "graph_admission_changed" });
  expect(network.writes).toHaveLength(6);
  expect(network.writes.some(write => write.path.endsWith("/threads_publish"))).toBe(false);
});

const publishes = (network: ReturnType<typeof carouselNetwork>) => network.writes.filter(write => write.path.endsWith("/threads_publish"));
test("a child container still IN_PROGRESS is polled on the injected clock then published exactly once", async () => {
  const world = await cardWorld(), network = carouselNetwork(world, false, { child3: ["IN_PROGRESS", "IN_PROGRESS", "FINISHED"] });
  const start = world.clock.now;
  const outcome = await executeApproved(world.draft.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch });
  expect(outcome.status).toBe("published");
  expect(network.statusReads["child3"]).toBe(3);
  expect(world.clock.now - start).toBeGreaterThanOrEqual(10_000);
  expect(publishes(network)).toHaveLength(1);
});
test("a parent container that never finishes within the poll budget refuses without publishing", async () => {
  const world = await cardWorld(), network = carouselNetwork(world, false, { parent: ["IN_PROGRESS"] });
  const outcome = await executeApproved(world.draft.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch });
  expect(outcome).toMatchObject({ status: "refused", reason: "graph_container_timeout" });
  expect(network.statusReads["parent"]).toBe(36);
  expect((await world.store.read()).drafts[0]!["graphDispatch"]).toMatchObject({ refusal: "graph_container_timeout" });
  expect(publishes(network)).toHaveLength(0);
});
for (const [status, reason] of [["ERROR", "graph_container_error"], ["EXPIRED", "graph_container_expired"]] as const) {
  test(`a child container that turns ${status} refuses without publishing`, async () => {
    const world = await cardWorld(), network = carouselNetwork(world, false, { child2: ["IN_PROGRESS", status] });
    const outcome = await executeApproved(world.draft.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch });
    expect(outcome).toMatchObject({ status: "refused", reason });
    expect(network.children).toHaveLength(2);
    expect((await world.store.read()).drafts[0]!["graphDispatch"]).toMatchObject({ refusal: reason });
    expect(publishes(network)).toHaveLength(0);
  });
}
