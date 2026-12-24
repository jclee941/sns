// allow: SIZE_OK - One controller shares provider holds, the run budget and journal admission across independent like/reply effects.
import type { BrowserBlocked, BrowserResult, IncomingComment as TextIncomingComment, ReplyCard } from "./browser";
import type { PostImageContext } from "../content/post-images";
import { LLM_CALL_TIMEOUT_MS } from "../content/writer";
import type { IncomingCommentState } from "./browser-comments";
import { unresolvedRecords } from "./reciprocity-journal";
import { incomingReplyHistory } from "./reciprocity-comment";
import { assertNativeAvailable } from "./native-history";
import { quarantinedTarget } from "./reciprocity-quarantine";
import { activityCardAge, validateCommenterProof } from "./reciprocity-source";
import { likeIncomingComment, replyToIncomingComment, type ReplyDispatch } from "./reciprocity-responses";
import { GRAPH_RESTRICTED, officialOwnPostContext, type OfficialComment, type OfficialIncoming, type OfficialPage } from "./official-incoming";
import type { RecentOwnPosts } from "./recent-own-posts";
import { PENDING_CAP, traverse, type DiscoveryRow } from "./incoming-discovery";
import { candidates, createCandidateIndex, savedCandidatePaths, type Candidate, type CandidateIndex, type Needs } from "./incoming-candidates";
import { traverseWebDiscovery } from "./incoming-web-discovery";
import type { IncomingCommentPorts } from "./incoming-comment-types";
import { INCOMING_SETTLEMENT_MS, INCOMING_START_WINDOW_MS } from "./incoming-comment-types";
import { mentionsAi, sweepAiComments, type AiHideReceipt } from "./ai-comment-hides";
import { rememberedDiscoverySkip, rememberDiscoverySkip } from "./discovery-skip-memory";
export type { IncomingCommentPorts, IncomingReplyText, IncomingWeb } from "./incoming-comment-types";
type Result = { readonly code: 0 | 1; readonly value: object };
/** Optional native read capability; legacy routes remain structurally compatible without claiming pixels. */
type IncomingComment = TextIncomingComment & { readonly parentImageContext?: PostImageContext };
const DISCOVERY_PAGES = 2, CONVERSATION_ROWS = 50, DEFER_MS = 86_400_000, GRAPH_WAIT_MS = 900_000;
class Stop { constructor(readonly result: Result) {} }
const pathOf = (permalink: string) => new URL(permalink).pathname;
const incompleteInventory = "native_read_reply_inventory_incomplete";

/** Eligible comments receive an independent like (web) and reply (Graph when usable, otherwise web),
 * each reserved in the canonical journal before its single dispatch. Reads are bounded per run. */
export async function runIncomingComments(options: { readonly owner: string; readonly limit: number; readonly execute: boolean },
  ports: IncomingCommentPorts): Promise<Result> {
  const counts = { checked: 0, liked: 0, replied: 0, planned: 0, already: 0, skipped: 0, deferred: 0, failed: 0, discovered: 0, hidden: 0 };
  const skipReasons: Record<string, number> = {};
  const skip = (reason: string) => { counts.skipped++; skipReasons[reason] = (skipReasons[reason] ?? 0) + 1; };
  const receipts: object[] = [], waits: { provider: "web" | "graph"; retryAt: number }[] = [], unavailable: string[] = [];
  const hides: AiHideReceipt[] = [];
  // Owner 2026-11-19 "AI숨김: 일상글에만": only replies under these published daily-life posts are hidden or withheld.
  const dailyLife = { ids: new Set(ports.aiHide?.posts.map(post => post.id)), paths: new Set(ports.aiHide?.posts.map(post => pathOf(post.permalink))) };
  const aiOnDailyLife = (graph: OfficialComment | null, page: IncomingCommentState | null): boolean =>
    (graph !== null && (dailyLife.ids.has(graph.rootId) || dailyLife.paths.has(pathOf(graph.comment.evidence.parentPermalink))) ||
      page !== null && dailyLife.paths.has(pathOf(page.comment.evidence.parentPermalink))) &&
    [graph?.comment.body, page?.comment.body].some(body => body !== undefined && mentionsAi(body));
  let recentOwn = ports.recentOwn;
  let uncertainReply = false;
  // Aggregate stage timings on the injected clock, so an admission cut-off can be told apart from slow reads or generation.
  const startedAt = ports.now(), requestedAt = Number(process.env.SNS_JOB_REQUESTED_AT), enteredAt = Number(process.env.SNS_PUBLISH_ENTERED_AT);
  const queueWaitMs = Number.isSafeInteger(requestedAt) && Number.isSafeInteger(enteredAt) && requestedAt > 0 && enteredAt >= requestedAt
    ? enteredAt - requestedAt : undefined;
  const timings = { readMs: 0, generationMs: 0, generations: 0, generationFallbacks: 0, confirmMs: 0 };
  const timed = async <T>(stage: "readMs" | "generationMs" | "confirmMs", work: () => Promise<T>): Promise<T> => {
    const at = ports.now();
    try { return await work(); } finally { timings[stage] += ports.now() - at; }
  };
  let ordered: readonly Candidate[] = [], openSeen = 0, reached = 0, loopAt: number | undefined;
  let backlogIndex: CandidateIndex | null = null;
  const unanswered: Candidate[] = [];
  const backlog = () => {
    const stillOpen = (target: Candidate) => {
      if (backlogIndex === null) return true;
      const need = backlogIndex.needs(target);
      return need.like || need.reply;
    };
    const left = [...unanswered.filter(target => !deferred.has(target.path)), ...ordered.slice(reached).filter(stillOpen)];
    const dated = left.map(target => target.cardAt).filter(at => at > 0);
    return { seen: openSeen, answered: counts.replied, deferredToNext: left.length,
      ...(dated.length > 0 ? { oldestUnansweredAgeMs: Math.max(0, ports.now() - Math.min(...dated)) } : {}) };
  };
  const finish = (code: 0 | 1, status: string, detail?: object): Result => ({ code, value: { status, ...counts, skipReasons, receipts, hides,
    ...(waits.length > 0 ? { waits } : {}), ...(unavailable.length > 0 ? { unavailable } : {}),
    ...(!canAdmit() ? { stopReason: "deadline" } : {}),
    timings: { ...(queueWaitMs === undefined ? {} : { queueWaitMs }), inventoryMs: (loopAt ?? ports.now()) - startedAt, ...timings },
    backlog: backlog(), ...detail } });
  const owner = options.owner.toLowerCase(), now = ports.now;
  const deadlineAt = ports.deadlineAt ?? now() + INCOMING_START_WINDOW_MS + INCOMING_SETTLEMENT_MS;
  // A scheduled run admits new comments only inside its start window; a comment already admitted (its like, reply generation
  // and dispatch) may continue until the settlement reserve, so a slow model call cannot strand a liked comment unanswered.
  const startBefore = Math.min(ports.startBefore ?? Infinity, deadlineAt - INCOMING_SETTLEMENT_MS);
  const workBefore = deadlineAt - INCOMING_SETTLEMENT_MS;
  const canAdmit = () => now() < startBefore, withinRun = () => now() < workBefore;
  const deadlineBlocked: BrowserBlocked = { status: "blocked", reason: "missing_data", detail: "incoming_deadline" };
  if (!Number.isSafeInteger(options.limit) || options.limit < 0 || !/^[a-z0-9._]{1,30}$/.test(owner)) return finish(1, "invalid_input");
  const state = await ports.store.read();
  if (now() < state.updatedAt) return finish(1, "clock_rollback", { retryAt: state.updatedAt });
  assertNativeAvailable(state, now());
  if (!canAdmit()) return finish(0, "no_action");
  const stateIndex = createCandidateIndex(state);
  backlogIndex = stateIndex;
  const skipStore = ports.store.discoverySkips;
  let skipMemory = await skipStore?.read() ?? [];
  const replyCooling = (id: string) => rememberedDiscoverySkip(
    skipMemory.filter(row => row.reason === incompleteInventory && row.postId === id), id, now());
  const polling = ports.notifications === undefined && ports.continuation === undefined;
  let discovery = await ports.discovery.read();
  const deferred = new Map(discovery.deferred.filter(item => item.until > now()).map(item => [item.path, item.until]));
  const skippedDeferred = new Set<string>();
  const cooling = (path: string) => {
    const retryAt = deferred.get(path);
    if (retryAt === undefined) return false;
    if (!skippedDeferred.has(path)) {
      skippedDeferred.add(path); skip("deferred_path");
      receipts.push({ path, result: { status: "skipped", reason: "deferred_path", retryAt } });
    }
    return true;
  };
  let found: readonly DiscoveryRow[] = ports.notifications ?? [];
  if (ports.notifications !== undefined && unresolvedRecords(state).length === 0 && candidates(state, { activity: [], pending: discovery.pending, discovered: found }, cooling, stateIndex)
    .every(target => { const remaining = stateIndex.needs(target); return !remaining.like && !remaining.reply; })) {
    return finish(0, "no_action", { source: "threads-webhook" });
  }
  let web = ports.browser, official = ports.official ?? null;
  const graphWrites = ports.officialWrites !== false;
  const mismatch = (outcome: BrowserBlocked) => new Stop(finish(1, "blocked", { outcome }));
  const webFailed = (found: BrowserBlocked) => {
    if (found.reason === "identity_mismatch") throw mismatch(found);
    if (found.reason === "rate_limit") waits.push({ provider: "web", retryAt: found.retryAt ?? now() });
    else unavailable.push(found.detail);
    web = null;
  };
  const graphFailed = async (found: BrowserBlocked, holdUntil?: number) => {
    if (found.detail === GRAPH_RESTRICTED) {
      if (options.execute) await ports.onRestricted?.("meta_activity_restriction_2207051");
      throw new Stop(finish(1, "paused", { reason: "account_restricted", outcome: found }));
    }
    if (found.reason === "identity_mismatch") throw mismatch(found);
    const retryAt = holdUntil ?? (found.reason === "rate_limit" ? found.retryAt ?? now() + GRAPH_WAIT_MS : undefined);
    if (retryAt === undefined) unavailable.push(found.detail);
    else { waits.push({ provider: "graph", retryAt }); if (options.execute) await ports.onGraphHold?.(retryAt); }
    official = null;
  };
  try {
    if (web !== null) {
      const identity = await web.identity();
      if (identity.status === "blocked") webFailed(identity);
      else if (identity.value.toLowerCase() !== owner) throw mismatch({ status: "blocked", reason: "identity_mismatch", detail: "account_changed" });
    }
    if (official !== null) {
      if (!canAdmit()) return finish(0, "no_action");
      const identity = await official.identity();
      if (identity.status === "blocked") await graphFailed(identity);
      else if (identity.value !== owner) throw mismatch({ status: "blocked", reason: "identity_mismatch", detail: "graph_account_changed" });
    }
    if (web === null && (official === null || !graphWrites)) {
      if (!canAdmit()) return finish(0, "no_action");
      const retryAt = Math.min(...waits.map(item => item.retryAt));
      return waits.length > 0 ? finish(0, "wait", { reason: "rate_limit", retryAt }) : finish(1, "blocked", { reason: "no_transport" });
    }
    if (options.limit === 0 || !canAdmit()) return finish(0, "no_action");
    if (official !== null) {
      const port = official;
      official = { ...port, ownPosts: async after => {
        const result = await port.ownPosts(after);
        if (after === null && result.status === "ok" && recentOwn === undefined)
          recentOwn = officialOwnPostContext(owner, result.value.rows, now());
        return result;
      } };
    }
    if (!ports.continuation && official !== null && graphWrites && ports.aiHide !== undefined && ports.aiHide.posts.length > 0 && canAdmit()) {
      if (!(await ports.store.lock())) return finish(1, "busy");
      let sweep: Awaited<ReturnType<typeof sweepAiComments>>;
      try {
        const graphApi = official;
        sweep = await sweepAiComments({ official: graphApi, canStart: canAdmit,
          ledger: ports.aiHide.ledger, owner, postIds: ports.aiHide.posts.map(post => post.id), pagesPerPost: polling ? 2 : 1,
          execute: options.execute, now });
      } finally { await ports.store.unlock(); }
      hides.push(...sweep.hides);
      counts.hidden += sweep.hides.length;
      if (sweep.blocked !== undefined) await graphFailed(sweep.blocked);
    }
    const pages = Math.min(DISCOVERY_PAGES, Math.floor((PENDING_CAP - discovery.pending.length) / CONVERSATION_ROWS));
    if (polling && official !== null && canAdmit() && pages > 0) {
      const step = await traverse(official, owner, discovery, pages, canAdmit);
      discovery = step.state; found = step.rows; counts.discovered = found.length;
      if (step.blocked !== undefined) await graphFailed(step.blocked);
    }
    // Only Graph rows and signed notifications belong in the Graph cursor checkpoint. Web rows have already
    // been checkpointed separately and must not consume the limited space for unread Graph pages.
    const graphRows = found;
    if (polling && web?.incomingRepliesPage !== undefined && ports.webDiscovery !== undefined && canAdmit()) {
      if (!(await ports.store.lock())) return finish(1, "busy");
      try {
        const backlog = await ports.webDiscovery.read();
        const saved = savedCandidatePaths(state);
        const excluded = backlog.pending.filter(item => quarantinedTarget(state, { targetUsername: item.commenter })).map(item => item.path);
        const known = new Set([...saved, ...excluded, ...deferred.keys()]);
        const step = await traverseWebDiscovery(official, { incomingRepliesPage: web.incomingRepliesPage }, backlog, known, PENDING_CAP, canAdmit,
          row => { const need = stateIndex.needs(row); return !need.like && !need.reply; });
        if (options.execute) await ports.webDiscovery.save(step.state);
        found = [...new Map([...step.rows, ...found].map(row => [row.path, row])).values()];
        counts.discovered = found.length;
        if (step.blocked !== undefined) {
          if (step.blocked.reason === "missing_data") unavailable.push(step.blocked.detail);
          else if (step.provider === "graph") await graphFailed(step.blocked);
          else webFailed(step.blocked);
        }
      } finally { await ports.store.unlock(); }
    }
    let activity: ReplyCard[] = [];
    if (polling && web !== null && canAdmit()) {
      const scan = await web.activityCards(50);
      if (scan.status === "blocked") webFailed(scan);
      else activity = scan.value.items.flatMap(card => card.kind === "reply" && activityCardAge(card.cardAt, now()) !== "future"
        ? [{ commenter: card.actor, replyPath: card.replyPath, cardAt: card.cardAt }] : []);
    }
    const defer = (path: string) => { deferred.set(path, now() + DEFER_MS); counts.deferred++; };
    const settled = new Set<string>();
    async function recentContext(): Promise<RecentOwnPosts> {
      if (recentOwn !== undefined) return recentOwn;
      const graph = official;
      if (graph !== null && withinRun()) {
        const read = await timed("readMs", () => graph.ownPosts(null));
        if (read.status === "blocked") await graphFailed(read);
        else return recentOwn = officialOwnPostContext(owner, read.value.rows, now());
      }
      const browser = web;
      if (browser?.recentOwnPosts !== undefined && withinRun()) {
        const recentOwnPosts = browser.recentOwnPosts;
        const read = await timed("readMs", () => recentOwnPosts.call(browser));
        if (read.status === "ok") {
          if (read.value.status === "observed" && read.value.owner !== owner)
            throw mismatch({ status: "blocked", reason: "identity_mismatch", detail: "recent_own_account" });
          return recentOwn = read.value;
        }
        if (read.reason === "missing_data") unavailable.push(read.detail);
        else webFailed(read);
      }
      return recentOwn = { status: "unavailable" };
    }

    async function readGraph(id: string): Promise<OfficialComment | null> {
      const port = official;
      if (port === null || !withinRun()) return null;
      const read = await timed("readMs", () => port.comment(id));
      if (read.status === "ok") return read.value;
      if (read.reason !== "missing_data") await graphFailed(read);
      return null;
    }
    const readLevel = (port: OfficialIncoming, comment: OfficialComment) => timed("readMs", () => port.replyLevel(comment));
    let webMissing: string | null = null;
    async function readWeb(target: Candidate): Promise<IncomingCommentState | null> {
      const port = web;
      if (port === null || !withinRun()) return null;
      const card = { commenter: target.commenter, replyPath: target.path, cardAt: target.cardAt };
      const state = port.incomingCommentState;
      const read = await timed("readMs", () => state === undefined
        ? port.incomingComment(card).then((value): BrowserResult<IncomingCommentState> =>
          value.status === "ok" ? { status: "ok", value: { comment: value.value, replyable: true } } : value)
        : state.call(port, card));
      if (read.status === "ok") {
        const evidence = read.value.comment.evidence;
        if (evidence.commenter !== target.commenter || pathOf(evidence.replyPermalink) !== target.path) {
          counts.failed++; throw new Stop(finish(1, "invalid_response"));
        }
        return { comment: read.value.comment, replyable: read.value.replyable !== false,
          ...(read.value.replyLevel === undefined ? {} : { replyLevel: read.value.replyLevel }) };
      }
      if (read.reason === "missing_data") webMissing = read.detail; else webFailed(read);
      return null;
    }
    /** The reply transport is chosen before the reservation and never changes after it, whatever the outcome. */
    async function replyRoute(graph: OfficialComment | null, page: IncomingCommentState | null):
      Promise<{ readonly channel: "graph" | "web"; readonly comment: IncomingComment; readonly dispatch: ReplyDispatch } | "owner_replied" | null> {
      if (!withinRun()) return null;
      const port = official;
      if (ports.replyTransport !== "web" && graph !== null && port !== null && graphWrites) {
        const replyId = graph.comment.evidence.replyId;
        const replied = await timed("readMs", () => port.ownerReplied(replyId));
        if (replied.status === "ok") return replied.value ? "owner_replied"
          : { channel: "graph", comment: graph.comment, dispatch: (_comment, text) => port.reply(graph, text, withinRun) };
        if (replied.reason !== "missing_data") await graphFailed(replied);
        else unavailable.push(replied.detail);
      }
      const browser = web;
      if (ports.replyTransport === "graph" || page === null || browser === null) return null;
      return page.replyable ? { channel: "web", comment: page.comment, dispatch: (comment, text) => browser.replyToComment(comment, text) }
        : "owner_replied";
    }
    async function like(page: IncomingCommentState): Promise<boolean> {
      const browser = web;
      if (browser === null) return false;
      const likeComment = browser.likeComment;
      const result = await likeIncomingComment(page.comment, options, {
        browser: likeComment === undefined ? {} : {
          likeComment: comment => withinRun() ? likeComment.call(browser, comment) : Promise.resolve(deadlineBlocked),
        }, store: ports.store, now,
      });
      receipts.push({ replyId: page.comment.evidence.replyId, effect: "like", channel: "web", result });
      switch (result.status) {
        case "comment_like_recorded":
          if (result.like.status === "succeeded") { counts.liked++; return true; }
          counts.failed++;
          if (result.like.status === "uncertain") return false;
          if (result.outcome?.status === "blocked") webFailed(result.outcome); else web = null;
          return true;
        case "comment_like_planned": counts.planned++; return true;
        case "comment_like_duplicate": counts.already++; return false;
        case "comment_like_unsupported": unavailable.push("comment_like_unsupported"); return false;
        case "comment_like_busy": throw new Stop(finish(1, "busy"));
        case "unresolved": counts.deferred++; return false;
        case "clock_rollback": throw new Stop(finish(1, "clock_rollback", { retryAt: result.retryAt }));
        default: { const impossible: never = result; return impossible; }
      }
    }
    async function reply(route: { readonly channel: "graph" | "web"; readonly comment: IncomingComment; readonly dispatch: ReplyDispatch }) {
      if (!withinRun()) return false;
      const replyId = route.comment.evidence.replyId;
      if (route.channel === "web" && replyCooling(replyId)) { counts.deferred++; return false; }
      if (route.comment.parentText === undefined) {
        skip("missing_context");
        receipts.push({ replyId: route.comment.evidence.replyId, effect: "reply", result: { status: "no_reply", reason: "missing_context" } });
        return false;
      }
      const history = await recentContext();
      if (!withinRun() || route.channel === "web" && web === null || route.channel === "graph" && official === null) return false;
      const journal = await ports.store.read();
      const deal = await ports.dealEvidence?.(route.comment.evidence.parentPermalink);
      // Generation may not outlast the work deadline: the reply effect keeps its settlement reserve before the job deadline.
      const timeoutMs = Math.min(LLM_CALL_TIMEOUT_MS, workBefore - now());
      if (timeoutMs <= 0) return false;
      const originalPostText = route.comment.parentText;
      const written = await timed("generationMs", () => ports.writeReply(route.comment.body, {
        originalPostText, recentOwnPosts: history, timeoutMs, ...(deal === undefined ? {} : { deal }),
        previousReplies: incomingReplyHistory(journal, route.comment.evidence),
        ...(route.comment.parentImageContext === undefined ? {} : {
          originalPostPermalink: route.comment.evidence.parentPermalink, originalPostUsername: owner,
          imageContext: route.comment.parentImageContext,
        }) }));
      timings.generations++;
      if (!withinRun()) return false;
      if (written.source === "no_reply") {
        // A reply cut off by this run's deadline is simply answered by a later run. 2026-11-27: a comment the model declined
        // (no_reply) was generated again on every ten-minute poll; it now waits out the ordinary path deferral.
        if (written.reason === "model_unavailable") counts.failed++;
        else if (written.reason === "deadline") counts.deferred++;
        else {
          skip(written.reason);
          if (written.reason === "unsupported_reply") deferred.set(pathOf(route.comment.evidence.replyPermalink), now() + DEFER_MS);
        }
        receipts.push({ replyId: route.comment.evidence.replyId, effect: "reply", result: { status: "no_reply", reason: written.reason } });
        return false;
      }
      const text = written.text;
      const result = await timed("confirmMs", () => replyToIncomingComment(route.comment, text, { ...options, provider: route.channel }, {
        reply: (comment, text) => withinRun() ? route.dispatch(comment, text) : Promise.resolve(deadlineBlocked),
        store: ports.store, now,
      }));
      receipts.push({ replyId: route.comment.evidence.replyId, effect: "reply", channel: route.channel, source: written.source, result });
      switch (result.status) {
        case "reply_recorded": {
          if (result.acknowledgement.status === "succeeded") { counts.replied++; return true; }
          const outcome = result.outcome;
          if (route.channel === "web" && outcome?.status === "blocked" && outcome.reason === "missing_data" &&
            outcome.detail === incompleteInventory) {
            counts.deferred++;
            if (options.execute && skipStore !== undefined) {
              if (!await ports.store.lock()) throw new Stop(finish(1, "busy"));
              try {
                const at = now(), journal = await ports.store.read();
                if (at < journal.updatedAt) throw new Stop(finish(1, "clock_rollback", { retryAt: journal.updatedAt }));
                skipMemory = rememberDiscoverySkip(await skipStore.read(), replyId, incompleteInventory, at);
                await skipStore.save(skipMemory);
              } finally { await ports.store.unlock(); }
            }
            return false;
          }
          counts.failed++;
          if (outcome === undefined || outcome.status === "uncertain") { uncertainReply = true; return false; }
          if (route.channel === "web") { webFailed(outcome); return true; }
          if (outcome.detail === GRAPH_RESTRICTED) {
            if (options.execute) await ports.onRestricted?.("meta_activity_restriction_2207051");
            throw new Stop(finish(1, "paused", { reason: "account_restricted", outcome: result }));
          }
          await graphFailed(outcome);
          return true;
        }
        case "reply_planned": counts.planned++; return true;
        case "reply_duplicate": case "reply_already_handled": counts.already++; return false;
        case "reply_duplicate_text": skip("reply_duplicate_text"); return false;
        case "reply_not_requested": skip("reply_not_requested"); return false;
        case "reply_busy": throw new Stop(finish(1, "busy"));
        case "unresolved": counts.deferred++; return false;
        case "clock_rollback": throw new Stop(finish(1, "clock_rollback", { retryAt: result.retryAt }));
        default: { const impossible: never = result; return impossible; }
      }
    }
    /** Graph IDs and web IDs name one comment only when the canonical author, permalink, parent, time and body all agree. */
    const agree = (target: Candidate, graph: OfficialComment, page: IncomingCommentState | null) => {
      const a = graph.comment.evidence, b = page?.comment.evidence;
      return pathOf(a.replyPermalink) === target.path && a.commenter === target.commenter &&
        (b === undefined || (a.commenter === b.commenter && a.replyPermalink === b.replyPermalink &&
          a.parentPermalink === b.parentPermalink && a.repliedAt === b.repliedAt && graph.comment.body === page?.comment.body &&
          graph.comment.parentText === page?.comment.parentText));
    };
    const disagree = (target: Candidate) => {
      receipts.push({ path: target.path, result: { status: "cross_transport_mismatch" } });
    };
    /** Fresh canonical reads through every transport that may act, an exact cross-transport match, then like and reply. */
    async function visit(target: Candidate, need: Needs): Promise<boolean> {
      if (!withinRun()) return false;
      webMissing = null;
      let graph = official !== null && target.id !== null ? await readGraph(target.id) : null;
      let page = need.like || (need.reply && graph === null) ? await readWeb(target) : null;
      if (graph === null && official !== null && target.id === null && page !== null) graph = await readGraph(page.comment.evidence.replyId);
      if (!withinRun()) return false;
      if (graph !== null && !agree(target, graph, page)) {
        if (page?.replyLevel !== undefined && official !== null && withinRun()) {
          const ancestry = await readLevel(official, graph);
          if (ancestry.status === "ok" && (ancestry.value < 8 || page.replyLevel < 8) && ancestry.value !== page.replyLevel) {
            disagree(target); skip("cross_transport_mismatch"); return false;
          }
          if (ancestry.status === "blocked" && ancestry.reason !== "missing_data") await graphFailed(ancestry);
        }
        disagree(target); graph = null;
        if (page === null) page = await readWeb(target);
      }
      // Only the already matched canonical web child supplies a web PK to an official reply reservation.
      if (graph !== null && page?.comment.evidence.commenterWebId !== undefined) {
        graph = { ...graph, comment: { ...graph.comment, evidence: { ...graph.comment.evidence,
          commenterWebId: page.comment.evidence.commenterWebId } } };
      }
      // A daily-life AI mention is left to the hide sweep: never liked or answered.
      if (aiOnDailyLife(graph, page)) {
        skip("ai_comment"); receipts.push({ path: target.path, result: { status: "ai_comment" } }); return false;
      }
      let comment = graph?.comment ?? page?.comment;
      if (comment === undefined) {
        // Deleted or unreadable through the web, or unreadable through the only configured transport: recheck later.
        skip("canonical_unavailable");
        receipts.push({ path: target.path, result: { status: "canonical_unavailable",
          ...(webMissing === null ? {} : { reason: webMissing }) } });
        if (webMissing !== null || ports.browser === null) defer(target.path); return false;
      }
      let graphLevel: number | null = null;
      if (graph !== null && official !== null && withinRun()) {
        const ancestry = await readLevel(official, graph);
        if (ancestry.status === "ok") graphLevel = ancestry.value;
        else {
          if (ancestry.reason === "missing_data") unavailable.push(ancestry.detail);
          else await graphFailed(ancestry);
          graph = null;
          comment = page?.comment ?? comment;
        }
      }
      const webLevel = page?.replyLevel ?? null;
      if (!withinRun()) return false;
      if (graphLevel !== null && webLevel !== null &&
        (graphLevel < 8 || webLevel < 8) && graphLevel !== webLevel) {
        disagree(target); skip("cross_transport_mismatch"); return false;
      }
      const level = webLevel ?? graphLevel;
      // A level no transport proved this run is rechecked later; it never admits a like or a reply.
      if (level === null) {
        skip("reply_level_unproven");
        receipts.push({ path: target.path, result: { status: "reply_level_unproven" } });
        return false;
      }
      if (level < 1 || level >= 8) {
        skip("reply_chain_limit"); settled.add(target.path); defer(target.path);
        receipts.push({ path: target.path, result: { status: "reply_chain_limit", level } });
        return false;
      }
      const proof = { ...comment.evidence, observedAt: now() };
      const admitted = validateCommenterProof(proof, { owner, now: now(), maxAge: null });
      if (admitted.status === "invalid_response") { counts.failed++; throw new Stop(finish(1, "invalid_response")); }
      if (admitted.status === "skipped" || quarantinedTarget(state, { targetUsername: proof.commenter, postId: proof.parentId })) {
        const reason = admitted.status === "skipped" ? admitted.reason : "quarantined";
        skip(reason); defer(target.path);
        receipts.push({ path: target.path, result: { status: "skipped", reason } });
        return false;
      }
      if (!withinRun()) return false;
      let changed = need.like && page !== null ? await like(page) : false;
      if (!withinRun()) return changed;
      // A direct comment on the owner's original (level 1) is answered. Owner 2026-11-21 ("대댓글: 한 번만 더 답글"): a reply to the
      // owner's own comment or reply (level 2 or 3) gets one more answer through the web route that proved its owned parent;
      // deeper replies keep only their independent like, so one conversation never grows past a single extra answer.
      const nestedAnswer = level === 2 || level === 3;
      if (need.reply && level !== 1 && !nestedAnswer) {
        skip("nested_reply");
        // Saved journal proofs remain candidates after discovery settlement. Recheck them after the existing
        // deferral instead of spending the bounded read limit on the same unanswerable replies every poll.
        if (!need.like) { settled.add(target.path); defer(target.path); }
        receipts.push({ path: target.path, result: { status: "nested_reply", level } });
      } else if (need.reply) {
        let route = await replyRoute(nestedAnswer ? null : graph, page);
        if (route === null && page === null && web !== null) {
          // The official route failed its own pre-check: the web transport may still serve this reply, chosen before reserving.
          page = await readWeb(target);
          if (aiOnDailyLife(graph, page)) {
            skip("ai_comment"); receipts.push({ path: target.path, result: { status: "ai_comment" } }); return changed;
          }
          if (page?.replyLevel !== undefined && graphLevel !== null && page.replyLevel !== graphLevel) {
            disagree(target); skip("cross_transport_mismatch"); return changed;
          }
          if (page !== null && graph !== null && !agree(target, graph, page)) {
            disagree(target); skip("cross_transport_mismatch"); return changed;
          }
          route = await replyRoute(null, page);
        }
        if (route === "owner_replied") { receipts.push({ replyId: proof.replyId, effect: "reply", result: { status: "owner_replied" } }); defer(target.path); }
        else if (route !== null) changed = await reply(route) || changed;
      }
      return changed;
    }

    let handled = 0;
    loopAt = now();
    const priority = new Set((ports.notifications ?? []).map(row => row.path));
    ordered = ports.continuation !== undefined
      ? ports.continuation.filter(row => !cooling(row.path) && !stateIndex.tracked(row))
      : [...candidates(state, { activity, pending: discovery.pending, discovered: found }, cooling, stateIndex)]
        .sort((a, b) => Number(priority.has(b.path)) - Number(priority.has(a.path)));
    openSeen = ordered.filter(target => { const need = stateIndex.needs(target); return need.like || need.reply; }).length;
    // Read once before the loop and refresh only after `visit()` runs, avoiding repeated full-journal reads across settled, cooling or unroutable targets.
    let loopIndex = ordered.length > 0 && canAdmit() ? createCandidateIndex(await ports.store.read()) : stateIndex;
    backlogIndex = loopIndex;
    for (const target of ordered) {
      if (handled >= options.limit || counts.checked >= options.limit || !canAdmit()) break;
      reached++;
      if (quarantinedTarget(state, { targetUsername: target.commenter })) {
        skip("quarantined");
        receipts.push({ path: target.path, result: { status: "skipped", reason: "quarantined" } });
        continue;
      }
      const need = loopIndex.needs(target);
      if (!need.like && !need.reply) { counts.already++; settled.add(target.path); continue; }
      const webOnlyReply = ports.replyTransport === "web" || official === null || !graphWrites;
      const ready = { ...need, like: need.like && need.likeRetryAt <= now(), reply: need.reply && need.replyRetryAt <= now() &&
        !(webOnlyReply && target.id !== null && replyCooling(target.id)) };
      if (!ready.like && !ready.reply) { counts.deferred++; continue; }
      if (!(ready.like && web !== null) && !(ready.reply && (web !== null || (official !== null && graphWrites)))) continue;
      counts.checked++;
      const repliedBefore = counts.replied;
      if (await visit(target, ready)) handled++;
      if (options.execute) {
        loopIndex = createCandidateIndex(await ports.store.read());
        backlogIndex = loopIndex;
      }
      if (ready.reply && counts.replied === repliedBefore) unanswered.push(target);
    }
    if (options.execute) {
      const journal = await ports.store.read(), journalIndex = createCandidateIndex(journal), seen = new Set<string>();
      backlogIndex = journalIndex;
      const pending = [...discovery.pending, ...graphRows].filter(row => !seen.has(row.path) && seen.add(row.path) &&
        !settled.has(row.path) && !deferred.has(row.path) && !journalIndex.tracked(row) &&
        (journalIndex.needs(row).like || journalIndex.needs(row).reply));
      // Notifications that do not fit remain in their durable inbox until a checkpoint or journal owns them.
      const next = { ...discovery, pending: polling ? pending : pending.slice(0, PENDING_CAP),
        deferred: [...deferred].map(([path, until]) => ({ path, until })).slice(-5000) };
      if (JSON.stringify(next) !== JSON.stringify(await ports.discovery.read())) {
        if (!(await ports.store.lock())) return finish(1, "busy");
        try { await ports.discovery.save(next); } finally { await ports.store.unlock(); }
      }
      if (ports.webDiscovery !== undefined && settled.size > 0) {
        if (!(await ports.store.lock())) return finish(1, "busy");
        try {
          const current = await ports.webDiscovery.read();
          const pendingWeb = current.pending.filter(row => !settled.has(row.path));
          if (pendingWeb.length !== current.pending.length) await ports.webDiscovery.save({ ...current, pending: pendingWeb });
        } finally { await ports.store.unlock(); }
      }
      if (ports.saveUnvisited && !counts.failed && !waits.length && web !== null && counts.checked < options.limit) {
        // Only carry the unused portion of the original turn. Saved historical proofs and already-tried paths
        // stay on their normal schedule even when the backlog is large.
        const fresh = new Set([...priority, ...activity.map(card => card.replyPath)]);
        const unvisited = ordered.slice(reached).filter(row => (ports.continuation !== undefined || fresh.has(row.path)) &&
          !journalIndex.tracked(row) && !deferred.has(row.path) &&
          !quarantinedTarget(journal, { targetUsername: row.commenter }));
        await ports.saveUnvisited(unvisited.slice(0, options.limit - counts.checked));
      }
    }
    const pending = unresolvedRecords(await ports.store.read());
    if (counts.failed > 0) return finish(1, uncertainReply ? "uncertain" : "partial", { pending });
    const worked = handled > 0 || counts.hidden > 0;
    return finish(0, !worked ? pending.length > 0 ? "deferred" : "no_action" : options.execute ? "recorded" : "planned",
      pending.length > 0 ? { ...(!worked ? { reason: "target_pending" } : {}), pending } : undefined);
  } catch (error) {
    if (error instanceof Stop) return error.result;
    throw error;
  }
}
