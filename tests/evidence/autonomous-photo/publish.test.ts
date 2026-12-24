import { expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { configuredPhoto } from "../../../src/engagement/photo-dispatch";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { sourceAlreadyUsed } from "../../../src/content/autonomous-photo-state";
import type { AutonomousPhotoPorts } from "../../../src/content/autonomous-photo-types";
import { ACCOUNT, PHOTO, world, iso } from "./fixture";

test("reserves durable browser intent and exact staged bytes before one native submit", async () => {
  // Given
  const w = await world(), source = await w.source();
  const ports: AutonomousPhotoPorts = { ...w.ports, photo: async options => ({
    prepare: async () => {},
    submit: async at => {
      const [intent] = await w.automatic();
      expect(intent).toMatchObject({ status: "publishing", publishChannel: "browser", mainAttemptedAt: iso(at), images: [options.imagePath] });
      expect(await readFile(options.imagePath)).toEqual(PHOTO);
      expect((await stat(options.imagePath)).mode & 0o777).toBe(0o644);
      expect((await stat(dirname(options.imagePath))).mode & 0o777).toBe(0o755);
      expect(sourceAlreadyUsed(await w.store.read(), source.id)).toBe(true);
      const receipt = await w.receipt(options, at);
      expect((await w.automatic())[0]?.["photoDispatch"]).toMatchObject({ postId: receipt.id, imageSha256: options.imageSha256 });
      w.events.push("submit"); return receipt;
    }, close: async () => {},
  }) };
  // When
  const result = await w.run(undefined, ports);
  // Then
  expect(result.value.status).toBe("published");
  expect(w.events.filter(event => event === "submit")).toHaveLength(1);
});

test.each(["null", "throw"] as const)("never replays an unknown %s submit even on a later day", async failure => {
  // Given
  const w = await world(), source = await w.source(), before = await w.sourceBytes(source);
  const ports: AutonomousPhotoPorts = { ...w.ports, photo: async () => ({ prepare: async () => {}, submit: async () => {
    w.events.push("submit"); if (failure === "throw") throw new Error("Fixture uncertain dispatch"); return null;
  }, close: async () => {} }) };
  // When
  const first = await w.run(undefined, ports);
  w.clock.now += 86400000;
  const second = await w.run(undefined, ports);
  // Then
  expect(first.value.status).toBe("uncertain");
  expect(second.value.status).toBe("unresolved");
  expect((await w.automatic())[0]?.status).toBe("publishing");
  expect(sourceAlreadyUsed(await w.store.read(), source.id)).toBe(true);
  expect(await w.sourceBytes(source)).toBe(before);
  expect(w.events.filter(event => event === "submit")).toHaveLength(1);
});

test.each(["missing_dispatch", "dispatch_hash", "dispatch_author", "dispatch_time", "dispatch_owner", "id", "permalink", "author", "time", "future", "image"] as const)(
  "keeps %s photo evidence unresolved instead of accepting a lookalike receipt", async mismatch => {
    // Given
    const w = await world(); await w.source();
    const ports: AutonomousPhotoPorts = { ...w.ports, photo: async options => ({ prepare: async () => {}, submit: async at => {
      w.events.push("submit");
      const base = configuredPhoto({ status: "ok", media: { media_type: 1, fbid: "3333333333", code: "PHOTO31",
        user: { username: ACCOUNT.username, pk: ACCOUNT.browserUserId }, caption: { text: options.caption } } }, options, at);
      if (base === null) throw new Error("Fixture dispatch missing");
      let dispatch = base;
      switch (mismatch) {
        case "dispatch_hash": dispatch = { ...base, imageSha256: "a".repeat(64) }; break;
        case "dispatch_author": dispatch = { ...base, authorId: "9999999999" }; break;
        case "dispatch_time": dispatch = { ...base, attemptedAt: at - 1 }; break;
        case "dispatch_owner": dispatch = { ...base, permalink: "https://www.threads.com/@other/post/PHOTO31" }; break;
        case "missing_dispatch": case "id": case "permalink": case "author": case "time": case "future": case "image": break;
        default: { const impossible: never = mismatch; return impossible; }
      }
      if (mismatch !== "missing_dispatch") await options.onDispatch?.(dispatch);
      return { id: mismatch === "id" ? "4444444444" : base.postId,
        permalink: mismatch === "permalink" ? base.permalink + "OTHER" : base.permalink,
        authorId: mismatch === "author" ? "9999999999" : ACCOUNT.browserUserId,
        takenAt: mismatch === "time" ? at - 1001 : mismatch === "future" ? at + 1001 : at,
        imageUrl: mismatch === "image" ? "http://fixture.invalid/wrong" : "https://fixture.invalid/photo.png" };
    }, close: async () => {} }) };
    // When
    const result = await w.run(undefined, ports);
    // Then
    expect(result.value.status).toBe("uncertain");
    expect((await w.automatic())[0]?.status).toBe("publishing");
    expect(w.events.filter(event => event === "submit")).toHaveLength(1);
  });

test("contends on the same real account lock as all existing publishers", async () => {
  // Given: subscribe to the exact submit event before starting the first attempt.
  const w = await world(); await w.source();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const ports: AutonomousPhotoPorts = { ...w.ports, photo: async options => ({ prepare: async () => {}, submit: async at => {
    started.resolve(); await release.promise; return w.receipt(options, at);
  }, close: async () => {} }) };
  const running = w.run(undefined, ports);
  await started.promise;
  // When: another store instance tries to enter that account.
  const contender = createNormalPostStore(w.paths.dataDir, ACCOUNT.id);
  const acquired = await contender.lock();
  if (acquired) await contender.unlock();
  const second = await w.run();
  release.resolve();
  // Then
  expect(acquired).toBe(false);
  expect(second.value).toEqual({ status: "busy" });
  expect((await running).value.status).toBe("published");
});

test.each(["hold", "account", "media", "stage", "day", "source", "occupancy"] as const)("rechecks late %s changes before reservation", async change => {
  // Given
  const w = await world(), source = await w.source(), media = source.ownerReview?.media;
  if (media === undefined || media === null) throw new Error("Fixture photo missing");
  const ports: AutonomousPhotoPorts = { ...w.ports, photo: async options => ({
    prepare: async () => {
      switch (change) {
        case "hold": await w.configure({ SNS_WRITES_PAUSED: "true" }); break;
        case "account": await w.configure({ THREADS_USER_ID: "9999999999" }); break;
        case "media": await writeFile(media.path, "changed"); break;
        case "stage": await writeFile(options.imagePath, "changed"); break;
        case "day": w.clock.now = Date.UTC(2026, 10, 1, 16); break;
        case "source": await writeFile(join(w.paths.dataDir, "drafts", `${source.id}.json`),
          JSON.stringify({ ...source, topicTag: "changed" })); break;
        case "occupancy": await writeFile(join(w.paths.dataDir, "drafts", "manual.json"), JSON.stringify({
          id: "manual", createdAt: iso(w.clock.now - 7200000), kind: "normal", main: "manual", reply: "", links: [], images: [],
          status: "published", publishedAt: iso(w.clock.now - 7200000) })); break;
        default: { const impossible: never = change; return impossible; }
      }
    }, submit: async () => { w.events.push("submit"); return null; }, close: async () => {},
  }) };
  // When
  const result = await w.run(undefined, ports);
  // Then
  expect(["paused", "refused", "blocked", "no_action"]).toContain(result.value.status);
  expect((await w.automatic())[0]?.status).toBe("draft");
  expect(w.events).not.toContain("submit");
});

test("retains a reservation without submit when a hold lands during the final viewer check", async () => {
  // Given
  const w = await world(); await w.source();
  const ports: AutonomousPhotoPorts = { ...w.ports, identity: async () => ({
    status: async () => {
      if ((await w.automatic()).some(draft => draft.status === "publishing")) await w.configure({ SNS_WRITES_PAUSED: "true" });
      return { status: "ok", value: { source: "threads-web-graphql", username: ACCOUNT.username,
        browserUserId: ACCOUNT.browserUserId, capturedAt: w.clock.now } };
    }, close: async () => {},
  }) };
  // When
  const result = await w.run(undefined, ports);
  // Then
  expect(result.value.status).toBe("uncertain");
  expect((await w.automatic())[0]?.status).toBe("publishing");
  expect(w.events).not.toContain("submit");
});

test("leaves a legacy ambiguous record byte-for-byte unchanged and makes no attempt", async () => {
  // Given
  const w = await world(); await w.source();
  const old = { id: "legacy", createdAt: iso(w.clock.now - 86400000), kind: "normal" as const, main: "legacy ambiguity",
    reply: "", links: [], images: [], status: "publishing" as const, publishChannel: "browser", mainAttemptedAt: iso(w.clock.now - 86400000) };
  await w.save(old);
  const path = join(w.paths.dataDir, "drafts", "legacy.json"), before = await readFile(path);
  // When
  const result = await w.run();
  // Then
  expect(result.value).toEqual({ status: "unresolved", draftId: "legacy" });
  expect(await readFile(path)).toEqual(before);
  expect(w.events).toEqual([]);
});

test("rejects a mismatched live browser identity before generation or preparing a composer", async () => {
  // Given
  const w = await world();
  // When
  const result = await w.run(undefined, { ...w.ports, identity: async () => ({
    status: async () => ({ status: "identity_mismatch", reason: "viewer" }), close: async () => {},
  }) });
  // Then
  expect(result.value).toEqual({ status: "blocked", reason: "identity_unverified" });
  expect(w.events).toEqual([]);
});
