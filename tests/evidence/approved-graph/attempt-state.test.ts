import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { graphAttemptState, executeGraphApproved } from "../../../src/review/graph-publish";
import { writeAutomaticCardPreviewPolicy } from "../../../src/review/card-auto-preview";
import { checkHealth, parseHealthConfig } from "../../../src/runtime/health";
import { createTempDir, removeTempDir } from "../shared/temp-dir";
import { ACCOUNT, draftOf, fakeGraph, graphWorld } from "./fixture";

/** 21:30 KST on the day of the attempt (T0 is 18:00 KST, 2026-10-31): the card slot deadline. */
const DEADLINE = Date.parse("2026-10-31T21:30:00+09:00");

/** Runs one real Graph attempt and returns its stored draft plus the health findings read from a copy filed as that day's card. */
async function attempt(script: Parameters<typeof fakeGraph>[1], main: string) {
  const w = await graphWorld(), photo = await w.approvedPhoto(main), graph = fakeGraph(w, script);
  const first = await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch });
  const stored = draftOf(await w.store.read(), photo.id);
  const root = await createTempDir("attempt-state-");
  try {
    const dataDir = join(root, "data"), file = join(dataDir, "drafts", `${photo.id}.json`);
    await mkdir(join(dataDir, "drafts"), { recursive: true });
    await writeAutomaticCardPreviewPolicy(dataDir, { id: ACCOUNT.id, username: ACCOUNT.username } as never, true, false, false, false);
    await writeFile(file, JSON.stringify({ ...stored, normalTheme: "card-news" }));
    const before = await readFile(file, "utf8");
    const config = parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: ["review-buttons"], dataDir,
      accountId: ACCOUNT.id, ledgerPath: join(root, "ledger.json") });
    const findings = (await checkHealth(config, DEADLINE)).findings.filter(finding => finding.kind === "post_slot_missed");
    expect(await readFile(file, "utf8")).toBe(before);
    return { w, photo, graph, first, stored, findings };
  } finally { await removeTempDir(root); }
}

test("a container refused before threads_publish reads as a refused slot failure and is never dispatched again", async () => {
  const { w, photo, graph, first, stored, findings } = await attempt({ statuses: ["ERROR"] }, "퇴근길 반하리 해요");
  expect(first).toEqual({ status: "refused", draftId: photo.id, reason: "graph_container_error" });
  expect(graphAttemptState(stored)).toBe("refused");
  expect(findings).toEqual([expect.objectContaining({ id: "post-slot-refused:card:2026-10-31", slotState: "refused", result: "card" })]);
  const writes = graph.writes().length;
  expect(await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch })).toEqual(first);
  expect(graph.writes()).toHaveLength(writes);
  expect(draftOf(await w.store.read(), photo.id)).toEqual(stored);
});

test("a lost publish response stays unresolved and is never dispatched again", async () => {
  const { w, photo, graph, first, stored, findings } = await attempt({ publish: "lost" }, "주말 스하리 열어요");
  expect(first).toEqual({ status: "uncertain", draftId: photo.id });
  expect(graphAttemptState(stored)).toBe("unresolved");
  expect(findings).toEqual([expect.objectContaining({ id: "post-slot:card:2026-10-31", slotState: "unresolved", result: "card" })]);
  const writes = graph.writes().length;
  expect(await executeGraphApproved(photo.id, { ...w.ports, fetch: graph.fetch })).toEqual({ status: "unresolved", draftId: photo.id });
  expect(graph.writes()).toHaveLength(writes);
  expect(draftOf(await w.store.read(), photo.id)).toEqual(stored);
});

test("a draft without a reserved Graph attempt has no attempt state", () => {
  expect(graphAttemptState({ status: "draft", publishChannel: "graph" })).toBeNull();
  expect(graphAttemptState({ status: "published", publishChannel: "graph" })).toBeNull();
  expect(graphAttemptState({ status: "publishing", publishChannel: "browser" })).toBeNull();
});
