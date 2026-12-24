import { expect, onTestFinished } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import type { ThreadsIdentity, ThreadsPost } from "../../../src/integrations/threads-http";
import { createReciprocityStore, evaluateAcknowledgement } from "../../../src/engagement/reciprocity-journal";
import type { NativeHistory } from "../../../src/engagement/native-history";
import { reconcileGraphAcknowledgement } from "../../../src/engagement/acknowledgement-reconcile";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const ATTEMPT = Date.parse("2026-11-06T20:24:17.547Z"), NOW = ATTEMPT + 60_000;
export const ACCOUNT: ThreadsIdentity = { id: "10000000000000001", username: "demo_acct" };
export const WEB = { webId: "100", username: ACCOUNT.username };
export const ROOT: ThreadsPost = { id: "18000000000000021", username: ACCOUNT.username, text: "original",
  permalink: `https://www.threads.com/@${ACCOUNT.username}/post/Root`, timestamp: new Date(ATTEMPT - 20_000).toISOString(), is_reply: false };
export const INCOMING: ThreadsPost = { id: "18000000000000022", username: "fixture_actor_7", text: "incoming body",
  permalink: "https://www.threads.com/@fixture_actor_7/post/Incoming", timestamp: new Date(ATTEMPT - 10_000).toISOString(),
  is_reply: true, replied_to: { id: ROOT.id }, root_post: { id: ROOT.id } };
export const CHILD = { id: "18000000000000023", username: ACCOUNT.username, text: "exact reply",
  permalink: `https://www.threads.com/@${ACCOUNT.username}/post/Child`, timestamp: "2026-11-06T20:24:33Z",
  is_reply: true, replied_to: { id: INCOMING.id }, root_post: { id: ROOT.id } } satisfies ThreadsPost;

export async function fixture() {
  const dir = await createTempDir("acknowledgement-reconcile-");
  onTestFinished(() => removeTempDir(dir));
  const path = join(dir, `reciprocity-${ACCOUNT.id}.json`);
  const native: NativeHistory = { version: 1, binding: { accountId: ACCOUNT.id, ...WEB, persona: "eunji", accountNamespace: "app" },
    initializedAt: ATTEMPT - 30_000, runs: [], events: [], claims: [], actions: [], replies: [], grants: [], relations: [],
    holds: { web: 0, graph: 0, restriction: null, epoch: 0 }, checkpoints: [] };
  await Bun.write(path, JSON.stringify({ version: 1, accountId: ACCOUNT.id, updatedAt: ATTEMPT - 20_000,
    entries: [], nativeExchange: native, followReturns: [{ source: "owner-followers", targetUsername: "prior", targetId: "888",
      followedBy: true, observedAt: ATTEMPT - 25_000, attemptedAt: ATTEMPT - 24_000,
      status: "succeeded", action: "already", completedAt: ATTEMPT - 23_000 }] }));
  const store = createReciprocityStore(dir, ACCOUNT.id);
  expect(await store.lock()).toBe(true);
  try {
    const plan = evaluateAcknowledgement(await store.read(), { accountId: ACCOUNT.id, now: ATTEMPT,
      proof: { commenter: "fixture_actor_7", replyId: INCOMING.id, replyPermalink: INCOMING.permalink ?? "",
        parentId: ROOT.id, parentPermalink: ROOT.permalink ?? "", repliedAt: ATTEMPT - 10_000, observedAt: ATTEMPT - 1 },
      incomingText: INCOMING.text ?? "", text: CHILD.text ?? "" });
    if (plan.status !== "planned") throw new Error("fixture reservation");
    await store.save(plan.journal);
    await store.save({ ...plan.journal, acknowledgements: [{ ...plan.acknowledgement,
      status: "uncertain", comment: { status: "uncertain", text: plan.acknowledgement.comment.text } }] });
  } finally { await store.unlock(); }
  const original = (await store.read()).acknowledgements?.[0];
  if (original?.status !== "uncertain") throw new Error("fixture uncertain acknowledgement");
  const posts = new Map([[ROOT.id, { ...ROOT }], [INCOMING.id, { ...INCOMING }], [CHILD.id, { ...CHILD }]]);
  const pages: { data: readonly ThreadsPost[]; paging?: { cursors: { after: string } } }[] =
    [{ data: [CHILD], paging: { cursors: { after: "cursor1" } } }, { data: [] }];
  const state: { identity: ThreadsIdentity; pages: typeof pages; failure: string; reads: number; effects: number;
    opens: number; afterPost?: (id: string) => Promise<void> } =
    { identity: { ...ACCOUNT }, pages, failure: "", reads: 0, effects: 0, opens: 0 };
  const holds: number[] = [];
  const http = () => {
    state.opens++;
    return createThreadsHttp({ token: "fixture-token", expectedAppId: ACCOUNT.id, expectedUsername: ACCOUNT.username,
      now: () => NOW, fetch: async request => {
        if (request.method !== "GET") { state.effects++; throw new Error("social write forbidden"); }
        state.reads++;
        if (state.failure === "rate") return Response.json({ error: { code: 4 } },
          { status: 429, headers: { "retry-after": "900" } });
        if (state.failure === "refused") return Response.json({ error: { code: 100 } }, { status: 400 });
        if (state.failure === "restriction") return Response.json({ error: { code: 10, error_subcode: 2207051 } }, { status: 400 });
        if (state.failure === "network") throw new TypeError("fixture network");
        const url = new URL(request.url), id = url.pathname.split("/").at(-1) ?? "";
        if (id === "me") return Response.json(state.identity);
        if (id === "replies") {
          const after = url.searchParams.get("after");
          const index = after === null ? 0 : state.pages.findIndex(page => page.paging?.cursors.after === after) + 1;
          return Response.json(state.pages[index]);
        }
        const post = posts.get(id);
        await state.afterPost?.(id);
        return post ? Response.json(post) : Response.json({ error: { code: 100 } }, { status: 400 });
      } });
  };
  const input = { expected: original, account: ACCOUNT, webAccount: WEB, execute: true };
  const ports = { store, now: () => NOW, http, onGraphHold: async (at: number) => { holds.push(at); } };
  return { dir, path, store, original, native, state, posts, holds, input, ports,
    bytes: () => readFile(path, "utf8"), run: () => reconcileGraphAcknowledgement(input, ports) };
}
