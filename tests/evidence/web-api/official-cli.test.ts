import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { media, NOW, OWNER, wireFixture } from "./fixture";

const APP = "70007";
const granted = ["threads_basic", "threads_content_publish", "threads_manage_replies", "threads_keyword_search"];
const ambient = ["SNS_OPERATION_MODE", "SNS_INVITATION_FIRST_ENABLED", "SNS_WRITES_PAUSED", "SNS_WRITES_PAUSED_REASON"];
let fixture: Awaited<ReturnType<typeof wireFixture>>, originalOwner: string;
let saved: NodeJS.ProcessEnv, envPath: string;

beforeEach(async () => {
  originalOwner = OWNER.username; OWNER.username = "demo_acct";
  saved = { ...process.env };
  for (const key of ambient) delete process.env[key];
  fixture = await wireFixture();
  fixture.original.caption.text = "오늘도 스하리 = 반하리 하실 분 모여요 환영합니다";
  envPath = join(fixture.dir, "runtime.env");
  await Bun.write(envPath, [
    "SNS_PERSONA=eunji", `THREADS_USERNAME=${OWNER.username}`, `THREADS_USER_ID=${APP}`,
    "THREADS_ACCESS_TOKEN=synthetic-graph-token", `SNS_BROWSER_ACCOUNT_ID=${OWNER.webId}`,
    `SNS_WEB_SESSION_PATH=${join(fixture.dir, "session.json")}`,
    "SNS_OPERATION_MODE=review", "SNS_INVITATION_FIRST_ENABLED=true",
  ].join("\n") + "\n");
});
afterEach(async () => {
  await fixture.dispose(); process.env = saved; OWNER.username = originalOwner;
});

async function execute(mode: "available" | "missing_scope" | "graph_wait" | "wrong_account") {
  const graph: string[] = [];
  const store = createReciprocityStore(fixture.dir, APP);
  const fetchGraph = async (request: Request): Promise<Response> => {
    const url = new URL(request.url), endpoint = url.pathname;
    if (endpoint.endsWith("/debug_token")) {
      graph.push("permissions");
      if (mode === "graph_wait") return Response.json({ error: { code: 4 } }, {
        status: 429, headers: { "retry-after": "120" },
      });
      return Response.json({ data: { is_valid: true, user_id: mode === "wrong_account" ? "99999" : APP,
        scopes: mode === "missing_scope" ? granted.filter(scope => scope !== "threads_keyword_search") : granted } });
    }
    if (endpoint.endsWith("/keyword_search")) {
      graph.push("search");
      return Response.json({ data: [{ id: fixture.original.fbid, username: fixture.original.user.username,
        text: fixture.original.caption.text, permalink: fixture.candidate(fixture.original).permalink,
        timestamp: new Date(NOW - 10_000).toISOString(), is_reply: false, is_quote_post: false }] });
    }
    if (endpoint === `/v1.0/${APP}/threads` && request.method === "POST") {
      graph.push("reply");
      const form = new URLSearchParams(await request.text());
      const parent = [...fixture.posts.values()].find(post => post.fbid === form.get("reply_to_id"));
      if (!parent) return Response.json({ error: { code: 100 } }, { status: 400 });
      const text = form.get("text") ?? "";
      expect(text).toBe("함께 글 이야기 나누자");
      const journal = await store.read();
      expect(journal.entries).toHaveLength(1);
      expect(journal.entries[0]).toMatchObject({
        postId: parent.fbid,
        actions: { follow: "done", like: "done", repost: "done" },
        comment: { text },
      });
      const child = media("1700", "991700", { id: OWNER.webId, username: OWNER.username }, parent.pk, text, 1);
      child.taken_at = NOW / 1000;
      child.text_post_app_info.reply_to_author = { username: parent.user.username };
      fixture.posts.set(child.pk, child); fixture.parents.set(child.pk, parent.pk);
      parent.text_post_app_info.has_viewer_replied = true;
      return Response.json({ id: child.fbid });
    }
    if (endpoint === `/v1.0/${fixture.original.fbid}/repost` && request.method === "POST") {
      graph.push("repost");
      fixture.original.text_post_app_info.share_info.is_reposted_by_viewer = true;
      return Response.json({ id: "991701" });
    }
    throw new Error("Unexpected official endpoint");
  };
  const output = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const code = await runReciprocityCli(
      ["run", "--execute", "--web-api", "--invitation-first", "--query", "스하리", "--limit", "1"], {
        environment: () => readEnv(envPath), envPath, dataDir: fixture.dir, now: () => NOW,
        browser: async () => { throw new Error("Browser UI must not open"); },
        webApi: options => fixture.open(options),
        officialHttp: options => createThreadsHttp({ ...options, fetch: fetchGraph }),
        writeComment: async () => "함께 글 이야기 나누자",
        personaContext: async () => undefined,
      });
    return { code, graph, journal: await store.read(), value: JSON.parse(String(output.mock.calls.at(-1)?.[0])) };
  } finally { output.mockRestore(); }
}

test("the real CLI selects official search and reply only after granted scope proof", async () => {
  const result = await execute("available");
  expect(result.code).toBe(0);
  expect(result.value).toMatchObject({ status: "recorded", entry: { status: "succeeded" } });
  expect(result.graph).toEqual(["permissions", "search", "repost", "reply"]);
  expect(fixture.effects).toEqual([
    { kind: "follow", target: fixture.original.user.pk },
    { kind: "like", target: fixture.original.pk },
  ]);
  expect(result.journal.entries[0]?.comment).toMatchObject({ status: "done", text: "함께 글 이야기 나누자" });
});

test("missing proactive scopes keep the working web paths without pretending public API access", async () => {
  const result = await execute("missing_scope");
  expect(result.code).toBe(0);
  expect(result.graph).toEqual(["permissions", "repost"]);
  expect(fixture.effects).toEqual([
    { kind: "follow", target: fixture.original.user.pk },
    { kind: "like", target: fixture.original.pk },
    { kind: "reply", target: fixture.original.pk },
  ]);
  expect(result.journal.entries[0]?.status).toBe("succeeded");
});

test("a Graph permission-probe wait is retained while independent web effects remain available", async () => {
  const result = await execute("graph_wait");
  expect(result.code).toBe(0);
  expect(result.graph).toEqual(["permissions"]);
  expect((await readEnv(envPath))["SNS_GRAPH_RETRY_AT"]).toBe(String(NOW + 120_000));
  expect(fixture.effects.map(effect => effect.kind)).toEqual(["follow", "like", "repost", "reply"]);
  expect(result.journal.entries[0]?.status).toBe("succeeded");
});

test("a token for another app-scoped account stops before any public effect", async () => {
  const result = await execute("wrong_account");
  expect(result.code).toBe(1);
  expect(result.value).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  expect(result.graph).toEqual(["permissions"]);
  expect(fixture.effects).toEqual([]);
  expect(result.journal.entries).toEqual([]);
});
