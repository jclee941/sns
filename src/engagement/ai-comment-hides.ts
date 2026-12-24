// Owner 2026-11-19, "일상글( 댓글 ai언급 시 숨김처리)" then "AI숨김: 일상글에만(추천)": replies that mention AI are hidden
// (never deleted) only under 은지's own daily-life posts. Restores the Graph hide path removed in #101, scoped to those posts.
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import type { BrowserBlocked } from "./browser";
import { GRAPH_RESTRICTED, type OfficialIncoming } from "./official-incoming";
import { isRecord as object } from "../config/record";

const LATIN_WORD = (word: string) => new RegExp(`(^|[^\\p{Script=Latin}])${word}(?!\\p{Script=Latin})`, "iu");
const AI = LATIN_WORD("ai"), GPT = LATIN_WORD("gpt"), KOREAN = /에이\s*아이|인공\s*지능|챗\s*gpt|챗\s*지피티|chat\s*gpt/iu;
/** "ai"/"gpt" as a standalone Latin word (so "said", "AIR", "Aiden" never match), 에이아이, 인공지능 and 챗GPT, after NFKC. */
export const mentionsAi = (text: string): boolean => {
  const normalized = text.normalize("NFKC");
  return AI.test(normalized) || GPT.test(normalized) || KOREAN.test(normalized);
};

type Entry = {
  readonly replyId: string;
  readonly postId: string;
  readonly excerpt: string;
  readonly attemptedAt: number;
  readonly status: "pending" | "unknown" | "hidden";
};
type Ledger = { readonly version: 1; readonly accountId: string; readonly entries: readonly Entry[] };
const ID = /^[1-9]\d{0,63}$/;

/** Caller holds the account reciprocity lock for all reads and writes. */
export function createAiHideLedger(dataDir: string, accountId: string) {
  if (!ID.test(accountId)) throw new Error("invalid_ai_hide_account");
  const path = join(dataDir, `ai-comment-hides-${accountId}.json`);
  const parse = (value: unknown): Ledger => {
    if (!object(value) || Object.keys(value).sort().join(",") !== "accountId,entries,version" ||
      value.version !== 1 || value.accountId !== accountId || !Array.isArray(value.entries)) throw new Error("invalid_ai_hide_ledger");
    const entries = value.entries.map((entry: unknown): Entry => {
      if (!object(entry) || Object.keys(entry).sort().join(",") !== "attemptedAt,excerpt,postId,replyId,status" ||
        typeof entry.replyId !== "string" || !ID.test(entry.replyId) || typeof entry.postId !== "string" || !ID.test(entry.postId) ||
        typeof entry.excerpt !== "string" || entry.excerpt.length > 120 || typeof entry.attemptedAt !== "number" ||
        !Number.isSafeInteger(entry.attemptedAt) || entry.attemptedAt < 0 ||
        (entry.status !== "pending" && entry.status !== "unknown" && entry.status !== "hidden")) throw new Error("invalid_ai_hide_ledger");
      return { replyId: entry.replyId, postId: entry.postId, excerpt: entry.excerpt, attemptedAt: entry.attemptedAt, status: entry.status };
    });
    return { version: 1, accountId, entries };
  };
  return {
    async read(): Promise<Ledger> {
      try { return parse(JSON.parse(await readFile(path, "utf8"))); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return { version: 1, accountId, entries: [] };
        throw error;
      }
    },
    async save(value: Ledger): Promise<void> {
      const next = parse(value);
      await writeFileAtomic(path, JSON.stringify(next) + "\n", { sync: "file+dir", syncDirectory: dataDir });
    },
  };
}
export type AiHideLedger = ReturnType<typeof createAiHideLedger>;
export type AiHideReceipt = { readonly replyId: string; readonly excerpt: string; readonly hideStatus: string };

/** Rereads the direct replies of exactly the given daily-life Graph post ids; no other post is ever read or moderated.
 * A reply with a ledger entry is hidden again only after a status read proves it is visible, so nothing is re-hidden blindly. */
export async function sweepAiComments(input: {
  readonly official: OfficialIncoming; readonly ledger: AiHideLedger; readonly owner: string;
  readonly postIds: readonly string[]; readonly pagesPerPost: number; readonly execute: boolean; readonly now: () => number;
  readonly canStart?: () => boolean;
}): Promise<{ readonly hides: readonly AiHideReceipt[]; readonly blocked?: BrowserBlocked }> {
  const { official, ledger, owner, execute, now } = input;
  const canStart = input.canStart ?? (() => true);
  let state = await ledger.read();
  const hides: AiHideReceipt[] = [];
  const settle = async (index: number, status: Entry["status"]) => {
    const selected = state.entries[index];
    if (selected === undefined) throw new Error("invalid_ai_hide_index");
    const entries = state.entries.map((entry, i) => i === index || (status === "hidden" && entry.replyId === selected.replyId)
      ? { ...entry, status } : entry);
    state = { ...state, entries };
    if (execute) await ledger.save(state);
  };
  for (const postId of input.postIds) {
    if (!ID.test(postId)) continue;
    let replyAfter: string | null = null;
    for (let page = 0; page < input.pagesPerPost; page++) {
      if (!canStart()) return { hides };
      const replies = await official.moderationReplies(postId, replyAfter);
      if (replies.status === "blocked") return { hides, blocked: replies };
      for (const reply of replies.value.rows) {
        if (!canStart()) return { hides };
        if (reply.is_reply !== true || reply.replied_to?.id !== postId || reply.username?.toLowerCase() === owner ||
          typeof reply.text !== "string" || !mentionsAi(reply.text)) continue;
        const existing = state.entries.findLast(entry => entry.replyId === reply.id);
        if (reply.hide_status === "HIDDEN") {
          if (state.entries.some(entry => entry.replyId === reply.id && entry.status !== "hidden")) {
            state = { ...state, entries: state.entries.map(entry => entry.replyId === reply.id ? { ...entry, status: "hidden" } : entry) };
            if (execute) await ledger.save(state);
            hides.push({ replyId: reply.id, excerpt: reply.text.slice(0, 120), hideStatus: "HIDDEN" });
          }
          continue;
        }
        if (existing !== undefined || reply.hide_status !== "NOT_HUSHED") {
          const observed = await official.hideStatus(reply.id);
          if (observed.status === "blocked") return { hides, blocked: observed };
          if (observed.value === "HIDDEN" && existing !== undefined && existing.status !== "hidden") {
            const index = state.entries.findLastIndex(entry => entry.replyId === reply.id && entry.status !== "hidden");
            await settle(index, "hidden");
            hides.push({ replyId: reply.id, excerpt: existing.excerpt, hideStatus: "HIDDEN" });
          }
          if (observed.value !== "NOT_HUSHED") continue;
        }
        if (!execute || !canStart()) continue;
        const entry: Entry = { replyId: reply.id, postId, excerpt: reply.text.slice(0, 120), attemptedAt: now(), status: "pending" };
        state = { ...state, entries: [...state.entries, entry] };
        await ledger.save(state);
        const index = state.entries.length - 1, sent = await official.hideReply(reply.id);
        if (sent.status === "blocked" && (sent.reason === "rate_limit" || sent.detail === GRAPH_RESTRICTED)) {
          await settle(index, "unknown");
          return { hides, blocked: sent };
        }
        const observed = await official.hideStatus(reply.id);
        if (observed.status === "ok" && observed.value === "HIDDEN") {
          await settle(index, "hidden");
          hides.push({ replyId: entry.replyId, excerpt: entry.excerpt, hideStatus: "HIDDEN" });
        } else await settle(index, "unknown");
        if (sent.status === "blocked") return { hides, blocked: sent };
        if (observed.status === "blocked") return { hides, blocked: observed };
      }
      replyAfter = replies.value.after;
      if (replyAfter === null || replies.value.rows.length === 0) break;
    }
  }
  return { hides };
}
