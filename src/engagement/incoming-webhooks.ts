import { officialPermalink } from "./official-incoming";
import { PENDING_CAP } from "./incoming-discovery";
import type { DiscoveryRow, DiscoveryStore } from "./incoming-discovery";
import { createCandidateIndex } from "./incoming-candidates";
import { quarantinedTarget } from "./reciprocity-quarantine";
import type { ReciprocityStore } from "./reciprocity-journal";
import { createThreadsWebhookInbox } from "../integrations/threads-webhook-inbox";
import type { ThreadsWebhookReceipt } from "../integrations/threads-webhook-inbox";
import { webhookChanges } from "../integrations/threads-webhook";
import type { NormalDraft } from "../content/normal-posts";
import { appendNotices, ownNoticeChanges, readNotices, resolveNotice } from "./threads-notices";
import type { NoticeChange, NoticeOutcome, NoticeReader, ThreadsNotice } from "./threads-notices";

/** Signed notification data supplies candidate IDs, never reply text or authority to perform an effect. */
function rowsOf(receipt: ThreadsWebhookReceipt, owner: string): readonly DiscoveryRow[] {
  const payload = receipt.payload;
  if (payload.topic !== "moderate") return [];
  return (webhookChanges(payload.values) ?? []).flatMap(({ field, value }) => {
    if (field !== "replies" || typeof value.id !== "string" || !/^[1-9]\d{0,63}$/.test(value.id) ||
      typeof value.username !== "string" || !/^[a-z0-9._]{1,30}$/i.test(value.username) ||
      value.username.toLowerCase() === owner || typeof value.permalink !== "string") return [];
    const commenter = value.username.toLowerCase();
    const permalink = officialPermalink({ id: value.id, username: commenter, permalink: value.permalink });
    return permalink === null ? [] : [{ id: value.id, path: new URL(permalink).pathname, commenter }];
  });
}

export async function loadWebhookComments(options: {
  readonly dataDir: string; readonly appId: string; readonly owner: string; readonly accountId: string;
  readonly discovery: DiscoveryStore; readonly store: ReciprocityStore; readonly now: () => number;
}) {
  const inbox = createThreadsWebhookInbox(options.dataDir);
  const receipts = await inbox.pending(options.appId, PENDING_CAP);
  const owner = options.owner.toLowerCase();
  const entries = receipts.map(receipt => ({ receipt, rows: rowsOf(receipt, owner), notices: ownNoticeChanges(receipt, owner) }));
  const rows = [...new Map(entries.flatMap(item => item.rows.map(row => [row.path, row] as const))).values()];
  const noticeKey = (change: NoticeChange) => change.field + ":" + change.id, outcomes = new Map<string, NoticeOutcome>();
  const changes = [...new Map(entries.flatMap(item => item.notices.map(change => [noticeKey(change), change] as const))).values()];
  return {
    received: receipts.length,
    rows,
    noticeChanges: changes.length,
    /** Own publish/delete notices decided by official reads; records persist before any receipt is acknowledged. */
    async resolveNotices(deps: { readonly reader: NoticeReader; readonly drafts: readonly NormalDraft[]; readonly canStart?: () => boolean }) {
      const counts = { published: 0, deleted: 0, ignored: 0, pending: 0 };
      const notices: ThreadsNotice[] = [...await readNotices(options.dataDir, options.accountId)];
      const decided: (readonly [string, NoticeOutcome])[] = [], added: ThreadsNotice[] = [];
      for (const change of changes) {
        if (deps.canStart?.() === false) break;
        const result = await resolveNotice(change, { reader: deps.reader, owner, drafts: deps.drafts, notices, now: options.now() });
        decided.push([noticeKey(change), result.outcome]);
        if (result.notice === undefined) counts[result.outcome === "pending" ? "pending" : "ignored"]++;
        else { added.push(result.notice); notices.push(result.notice); counts[result.notice.kind]++; }
      }
      await appendNotices(options.dataDir, options.accountId, added);
      for (const [key, outcome] of decided) outcomes.set(key, outcome);
      return counts;
    },
    /** Only a durable discovery checkpoint or journal takes ownership; otherwise the original receipt stays pending. */
    async settle(): Promise<number> {
      if (entries.length === 0 || !await options.store.lock()) return 0;
      try {
        const journal = await options.store.read(), discovery = await options.discovery.read();
        const index = createCandidateIndex(journal);
        const pendingIds = new Set(discovery.pending.map(item => item.id));
        const pendingPaths = new Set(discovery.pending.map(item => item.path));
        const deferredPaths = new Set(discovery.deferred.map(item => item.path));
        let acknowledged = 0;
        for (const { receipt, rows: candidates, notices } of entries) {
          const live = candidates.filter(row => !quarantinedTarget(journal, { targetUsername: row.commenter }));
          const owned = live.every(row => index.tracked(row) || pendingIds.has(row.id) || pendingPaths.has(row.path) ||
            deferredPaths.has(row.path));
          // Notice changes stay pending until an official read decided them (a Graph hold or transient failure retries later).
          const decided = notices.every(change => { const outcome = outcomes.get(noticeKey(change)); return outcome === "recorded" || outcome === "ignored"; });
          if (!owned || !decided) continue;
          await inbox.acknowledge(receipt.id, live.length === 0 ? "ignored" : "queued", options.now());
          acknowledged++;
        }
        return acknowledged;
      } finally { await options.store.unlock(); }
    },
  };
}
