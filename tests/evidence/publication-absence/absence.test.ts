import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore, planNormalPost } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { runPublicationAbsence } from "../../../src/content/publication-absence-cli";
import type { AbsencePorts } from "../../../src/content/publication-absence-cli";
import type { ThreadsPost } from "../../../src/integrations/threads-http";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-11-03T03:00:00Z"), ATTEMPT = "2026-11-01T15:01:17.166Z", ID = "autonomous-photo-fixture";
const MAIN = "책 한 권 펼쳐 두고 딴짓하는 중이야 스하리 해주면 반하리 갈게";
const PERMALINK = "https://www.threads.com/@demo_acct/post/FixturePost12";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

async function world(posts: readonly ThreadsPost[] = [{ id: "1", text: "다른 글", permalink: "https://www.threads.com/@demo_acct/post/Other",
  timestamp: "2026-10-31T00:00:00+0000" }], html = "<html><title>Threads</title></html>", lookup: "found" | "not_found" | "unavailable" = "not_found") {
  const dir = await createTempDir("sns-absence-");
  roots.push(dir);
  const store = createNormalPostStore(dir, "111");
  const draft: NormalDraft = { id: ID, createdAt: "2026-11-01T15:00:00.000Z", kind: "normal", persona: "eunji", normalStyle: "invite-photo-v1",
    normalTheme: "reciprocity-invite", main: MAIN, reply: "", links: [], images: ["/data/x.png"], status: "publishing", publishChannel: "browser",
    mainAttemptedAt: ATTEMPT, photoDispatch: { permalink: PERMALINK, postId: "90000000000000001" } };
  if (!(await store.lock())) throw new TypeError("Unexpected fixture lock");
  try { await store.save(draft); } finally { await store.unlock(); }
  const ports: AbsencePorts = { dataDir: dir, now: () => NOW,
    environment: async () => ({ THREADS_USER_ID: "111", SNS_REVIEW_OWNER_ID: "1001,1002" }),
    ownPosts: async () => ({ status: "ok", value: { data: posts } }), graphObject: async () => lookup, publicPage: async () => ({ status: 200, html }) };
  const file = join(dir, "drafts", `${ID}.json`);
  return { store, draft, ports, file };
}
const args = (...extra: string[]) => ["record", "--draft", ID, "--owner-user", "1002", "--owner-text", "미확정 글: 정리해 (추천)",
  "--owner-at", "2026-11-03T02:20:00.000Z", ...extra];

test("planning checks the evidence and writes nothing; executing records once and the attempt stops blocking", async () => {
  // Given: an unresolved reserved attempt that the account's posts and the public page do not show.
  const w = await world(), before = await readFile(w.file, "utf8");
  expect(planNormalPost(await w.store.read(), "eunji")).toEqual({ status: "unresolved", draftId: ID });
  // When: the operator plans, then executes.
  const planned = await runPublicationAbsence(args(), w.ports);
  expect(await readFile(w.file, "utf8")).toBe(before);
  const recorded = await runPublicationAbsence(args("--execute"), w.ports);
  // Then: one exact settlement, every other byte unchanged, nothing unresolved and the draft never selected again.
  expect(planned).toMatchObject({ code: 0, value: { status: "planned",
    absence: { evidence: { exactMatches: 0, scanned: 1, dispatchedPost: { id: "90000000000000001", found: false } } } } });
  expect(recorded).toMatchObject({ code: 0, value: { status: "recorded" } });
  const stored = (await w.store.read()).drafts.find(item => item.id === ID);
  if (stored === undefined) throw new TypeError("Missing settled draft");
  const { publicationAbsence, ...rest } = stored;
  expect(publicationAbsence).toMatchObject({ decision: { userId: "1002" }, evidence: { permalink: PERMALINK } });
  expect(rest).toEqual(w.draft);
  expect(planNormalPost(await w.store.read(), "eunji")).toMatchObject({ status: "planned", draft: null });
  expect(await runPublicationAbsence(args("--execute"), w.ports)).toEqual({ code: 1, value: { status: "refused", reason: "not_unresolved" } });
});

test("the store never lets a settlement change or disappear", async () => {
  const w = await world();
  await runPublicationAbsence(args("--execute"), w.ports);
  const stored = (await w.store.read()).drafts.find(item => item.id === ID);
  if (stored === undefined) throw new TypeError("Missing settled draft");
  const { publicationAbsence: _absence, ...removed } = stored;
  if (!(await w.store.lock())) throw new TypeError("Unexpected lock");
  try {
    await expect(w.store.save(removed as NormalDraft, stored)).rejects.toThrow();
    await expect(w.store.save({ ...stored, publicationAbsence: { ...(stored["publicationAbsence"] as object), version: 2 } } as unknown as NormalDraft, stored)).rejects.toThrow();
  } finally { await w.store.unlock(); }
});

test.each([
  ["a matching own post", [{ id: "2", text: MAIN, permalink: "https://www.threads.com/@demo_acct/post/Else", timestamp: ATTEMPT }], undefined, "public_match"],
  ["the attempt's own shortcode", [{ id: "3", text: "x", permalink: PERMALINK, timestamp: ATTEMPT }], undefined, "public_match"],
  ["a public page showing the post", undefined, `<html><meta property="og:description" content="${MAIN}"></html>`, "public_page_shows_post"],
  ["a public page rendered as the post itself", undefined, `<html><meta property="og:url" content="${PERMALINK}" /></html>`, "public_page_shows_post"],
] as const)("%s refuses and writes nothing", async (_label, posts, html, reason) => {
  const w = await world(posts, html), before = await readFile(w.file, "utf8");
  expect(await runPublicationAbsence(args("--execute"), w.ports)).toEqual({ code: 1, value: { status: "refused", reason } });
  expect(await readFile(w.file, "utf8")).toBe(before);
});

test("a logged-out login page that does not render the post is not evidence of the post", async () => {
  const loginWall = `<meta property="og:title" content="Threads &#x2022; &#xb85c;&#xadf8;&#xc778;" /><meta property="og:description" content="Threads에 가입하여 아이디어를 나누고" /><meta property="og:url" content="https://www.threads.com/" />`;
  const w = await world(undefined, loginWall);
  expect(await runPublicationAbsence(args(), w.ports)).toMatchObject({ code: 0, value: { status: "planned" } });
});

test.each([["found", "public_match"], ["unavailable", "graph_unavailable"]] as const)(
  "a dispatched post ID that Graph reports as %s refuses and writes nothing", async (lookup, reason) => {
  const w = await world(undefined, undefined, lookup), before = await readFile(w.file, "utf8");
  expect(await runPublicationAbsence(args("--execute"), w.ports)).toEqual({ code: 1, value: { status: "refused", reason } });
  expect(await readFile(w.file, "utf8")).toBe(before);
});

test("someone who is not a listed owner is refused before the store is read", async () => {
  const w = await world();
  const other = ["record", "--draft", ID, "--owner-user", "999", "--owner-text", "정리해", "--owner-at", "2026-11-03T02:20:00.000Z", "--execute"];
  expect(await runPublicationAbsence(other, w.ports)).toEqual({ code: 1, value: { status: "refused", reason: "owner" } });
});
