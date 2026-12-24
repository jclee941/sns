import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { approvalQueue, dispatchApproved, dispatchState } from "../../../src/review/approved-dispatch";
import { resolveReviewRuntime } from "../../../src/review/review-publish";
import { cardWorld, carouselNetwork } from "../card-news/review-fixture";
import { dealWorld, NOW } from "./fixture";
import { T0 } from "../approved-graph/fixture";

test("an old wait-until-17 sidecar does not block an approved immediate deal", async () => {
  const world = await dealWorld(true, false, false, NOW - 4 * 3_600_000), hash = world.draft.ownerReview!.approval!.approvalHash;
  const ports = { ...world.ports, publishTransport: "graph" as const };
  const runtime = await resolveReviewRuntime(ports), directory = join(world.dataDir, "approved-dispatch");
  await mkdir(directory);
  await writeFile(join(directory, `${world.draft.id}.json`), JSON.stringify({ version: 1,
    draftId: world.draft.id, approvalHash: hash, state: "waiting", retryAt: world.clock.now + 3 * 3_600_000 }));
  expect(await approvalQueue(runtime, world.clock.now)).toEqual({ pending: [world.draft.id], wait: null });
  const network = carouselNetwork(world);
  expect((await dispatchApproved(world.draft.id, { ...ports, fetch: network.fetch })).outcome.status)
    .toBe("published");
  expect(network.writes.filter(write => write.path.endsWith("/threads_publish"))).toHaveLength(1);
  expect(await dispatchState(runtime, world.draft.id, hash)).toEqual({ state: "handled" });
  expect((await dispatchApproved(world.draft.id, ports)).fresh).toBe(false);
});

test("policy waits are derived on every scan and never persisted as provider waits", async () => {
  const world = await cardWorld(true, "cpa", T0 - 4 * 3_600_000), hash = world.draft.ownerReview!.approval!.approvalHash;
  const env = { ...await world.ports.environment(world.envPath) };
  env["SNS_CARD_AUTO_PUBLISH"] = "true";
  const ports = { ...world.ports, environment: async () => env, publishTransport: "graph" as const };
  const runtime = await resolveReviewRuntime(ports);
  const expected = Date.parse("2026-10-31T17:00:00+09:00");
  expect(await approvalQueue(runtime, world.clock.now)).toEqual({ pending: [],
    wait: { draftId: world.draft.id, approvalHash: hash, retryAt: expected } });
  expect((await dispatchApproved(world.draft.id, ports)).outcome).toEqual({ status: "wait", retryAt: expected });
  expect(await dispatchState(runtime, world.draft.id, hash)).toBeNull();
  env["SNS_CARD_AUTO_PUBLISH"] = "false";
  expect(await approvalQueue(await resolveReviewRuntime(ports), world.clock.now)).toEqual({ pending: [world.draft.id], wait: null });
});

test("legacy provider waits are evaluated once then rewritten with a reason", async () => {
  const world = await cardWorld(), hash = world.draft.ownerReview!.approval!.approvalHash;
  const retryAt = world.clock.now + 60_000, directory = join(world.dataDir, "approved-dispatch");
  await mkdir(directory);
  const path = join(directory, `${world.draft.id}.json`);
  await writeFile(path, JSON.stringify({ version: 1, draftId: world.draft.id, approvalHash: hash, state: "waiting", retryAt }));
  const env = { ...await world.ports.environment(world.envPath) };
  env["SNS_GRAPH_RETRY_AT"] = String(retryAt);
  const ports = { ...world.ports, environment: async () => env, publishTransport: "graph" as const };
  const runtime = await resolveReviewRuntime(ports);
  expect((await approvalQueue(runtime, world.clock.now)).pending).toEqual([world.draft.id]);
  expect((await dispatchApproved(world.draft.id, ports)).outcome).toEqual({ status: "wait", retryAt });
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ state: "waiting", reason: "provider_wait", retryAt });
  expect(await approvalQueue(runtime, world.clock.now)).toEqual({ pending: [],
    wait: { draftId: world.draft.id, approvalHash: hash, retryAt } });
  expect((await dispatchApproved(world.draft.id, ports)).fresh).toBe(false);
});
