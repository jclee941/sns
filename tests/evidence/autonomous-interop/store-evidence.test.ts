import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore, planNormalPost } from "../../../src/content/normal-posts";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

test("store rejects malformed versioned dispatch and preserves legacy ambiguous metadata", async () => {
  const root = await createTempDir("sns-draft-evidence-");
  roots.push(root);
  const directory = join(root, "drafts"), path = join(directory, "legacy.json");
  await mkdir(directory);
  const legacy = { id: "legacy", createdAt: "2026-11-01T15:00:00.000Z", kind: "normal", persona: "eunji",
    main: "Historical content", reply: "", links: [], images: [], status: "publishing", publishChannel: "browser",
    mainAttemptedAt: "2026-11-01T15:01:17.166Z",
    photoDispatch: { postId: "90000000000000001", permalink: "https://www.threads.com/@demo_acct/post/Legacy" },
    historicalExtra: { arbitrary: ["retain", 1] } } as const;
  const bytes = JSON.stringify(legacy, null, 2) + "\n";
  await writeFile(path, bytes);
  const store = createNormalPostStore(root, "111");
  const snapshot = await store.read();
  expect(snapshot.drafts).toEqual([legacy]);
  expect(planNormalPost(snapshot, "eunji")).toEqual({ status: "unresolved", draftId: "legacy" });
  expect(await readFile(path, "utf8")).toBe(bytes);

  await writeFile(path, JSON.stringify({ ...legacy, photoDispatch: { ...legacy.photoDispatch, version: 1, source: "configure-response" } }));
  await expect(store.read()).rejects.toThrow("invalid_draft");

  const modernDispatch = { version: 1, source: "configure-response", imageSha256: "a".repeat(64),
    authorId: "111", attemptedAt: Date.parse(legacy.mainAttemptedAt), ...legacy.photoDispatch } as const;
  await writeFile(path, JSON.stringify({ ...legacy, photoDispatch: modernDispatch }));
  const modern = (await store.read()).drafts[0];
  expect(modern?.photoDispatch).toEqual(modernDispatch);
  if (modern?.photoDispatch?.version !== 1) throw new TypeError("Missing modern dispatch fixture");
  for (const invalid of [
    { graphDispatch: { version: 1, source: "graph-container", imageSha256: "not-a-hash", appUserId: "111", attemptedAt: 1 } },
    { photoReceipt: { id: "1", permalink: legacy.photoDispatch.permalink, authorId: "111", takenAt: "invalid", imageUrl: "https://example.test/image" } },
    { autonomousPhoto: { version: 1, policy: "eunji-auto-photo-v1" } },
  ]) {
    await writeFile(path, JSON.stringify({ ...legacy, ...invalid }));
    await expect(store.read()).rejects.toThrow("invalid_draft");
  }
  await writeFile(path, bytes);
  if (!await store.lock()) throw new TypeError("Unexpected fixture lock");
  try {
    const malformed = { ...modern, photoDispatch: { ...modern.photoDispatch, authorId: "invalid" } };
    await expect(store.save(malformed, snapshot.drafts[0])).rejects.toThrow("invalid_draft");
    expect(await readFile(path, "utf8")).toBe(bytes);
  } finally { await store.unlock(); }
});
