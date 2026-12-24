import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import { createReciprocityStore, type ReciprocityEntry } from "../../../src/engagement/reciprocity-journal";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1794135600000;
export const pending = { source: "inbound", targetUsername: "alice", postId: "8001", attemptedAt: NOW - 60_000,
  status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } } as const;
export const post = (username: string, id: string): BrowserCandidate => ({
  id, username, text: "스하리 = 반하리 같이 해요",
  webActorId: ({ alice: "9001", bob: "9002", carol: "9003", renamed: "9001", independent: "9004" } as Record<string, string>)[username],
  permalink: `https://www.threads.com/@${username}/post/T${id}`,
  evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true,
    replied: false, following: false, liked: false, reposted: false },
});
export const options = { owner: OWNER, persona: "eunji", personaContext: async () => undefined, queries: ["invitation"], limit: 10,
  execute: true, invitations: true } as const;

export async function fixture(entries: readonly ReciprocityEntry[] = [pending]) {
  const dir = await createTempDir("target-continuity-");
  const path = join(dir, `reciprocity-${ACCOUNT}.json`);
  await writeFile(path, JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1, entries }) + "\n");
  const calls: string[] = [];
  let clock = NOW;
  const store = () => createReciprocityStore(dir, ACCOUNT);
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    latestPost: async name => ({ status: "ok", value: post(name, name === "alice" ? "8001" : "8002") }),
    discover: async () => ({ status: "ok", value: [post("alice", "8003"), post("bob", "8002")] }),
    inboundAuthors: async () => ({ status: "ok", value: ["alice", "bob"] }),
    replyCards: async () => ({ status: "ok", value: [] }),
    commenterProof: async () => ({ status: "blocked", reason: "missing_data", detail: "no_comment" }),
    incomingComment: async () => ({ status: "blocked", reason: "missing_data", detail: "no_comment" }),
    replyToComment: async () => { throw new Error("unexpected incoming reply"); },
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    reactionEvidence: async () => ({ status: "blocked", reason: "missing_data", detail: "no_reaction" }),
    followers: async () => ({ status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER, pages: 1, complete: true,
      malformed: 0, members: ["alice", "carol"].map((username, index) => ({ username, id: index === 0 ? "9001" : "9003",
        relation: { followedBy: true, following: false, outgoingRequest: false } })) } }),
    planFollowBack: async () => ({ status: "ok", value: "ready" }),
    followBack: async target => { calls.push(`followBack:${target.username}`); return { status: "done" }; },
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: async target => { calls.push(`follow:${target.username}`); return { status: "done" }; },
    like: async target => { calls.push(`like:${target.username}`); return { status: "done" }; },
    repost: async target => { calls.push(`repost:${target.username}`); return { status: "done" }; },
    reply: async target => { calls.push(`reply:${target.username}`); return { status: "done",
      permalink: `https://www.threads.com/@${OWNER}/post/Reply${target.id}` }; },
    close: async () => {},
  };
  return { dir, path, calls, store, browser, now: () => clock, tick: () => ++clock,
    bytes: () => readFile(path, "utf8"), close: () => removeTempDir(dir),
    ports: () => ({ browser, store: store(), now: () => clock, owner: OWNER,
      writeComment: async (input: { readonly postAuthorUsername?: string }) =>
        input.postAuthorUsername === "bob" ? "함께 글 나누자" : "자주 소식 전하자",
      originalPost: async (input: { username: string; postId: string }) => browser.latestPost(input.username) }) };
}
