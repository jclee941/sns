import { parseArgs } from "node:util";
import { DEFAULT_DATA_DIR, ENV_PATH, readEnv } from "../config/env";
import { isRecord as object } from "../config/record";
import { createThreadsHttp } from "../integrations/threads-http";
import type { ThreadsHttpResult, ThreadsPage } from "../integrations/threads-http";
import { createNormalPostStore, planNormalPost } from "./normal-posts";
import { ownerDeletedValid, publicationAbsenceValid } from "./publication-absence";
import type { OwnerDeleted, PublicationAbsence } from "./publication-absence";
import { DEAL_THEME } from "./deal-source";
import type { NormalDraft } from "./normal-posts";
import { isSlackUserId } from "../integrations/notify/slack-format";

export interface AbsencePorts {
  readonly dataDir: string;
  readonly environment: () => Promise<Record<string, string>>;
  readonly ownPosts: (env: Readonly<Record<string, string>>, after: string | undefined) => Promise<ThreadsHttpResult<ThreadsPage>>;
  readonly graphObject: (env: Readonly<Record<string, string>>, id: string) => Promise<"found" | "not_found" | "unavailable">;
  readonly publicPage: (url: string) => Promise<{ readonly status: number; readonly html: string }>;
  readonly now: () => number;
}
export interface AbsenceResult { readonly code: 0 | 1; readonly value: object }

const client = (env: Readonly<Record<string, string>>) => createThreadsHttp({ token: env["THREADS_ACCESS_TOKEN"] ?? "",
  expectedAppId: env["THREADS_USER_ID"] ?? "", expectedUsername: (env["THREADS_USERNAME"] ?? "").replace(/^@/, "").toLowerCase(), now: Date.now });
const defaults: AbsencePorts = {
  dataDir: process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR,
  environment: () => readEnv(process.env["SNS_ENV_PATH"] ?? ENV_PATH),
  ownPosts: (env, after) => client(env).ownPosts(50, after),
  // Graph reads other accounts' posts by ID too, so "does not exist" (100/33) for the account's own dispatched ID means it is gone.
  graphObject: async (env, id) => {
    const result = await client(env).post(id);
    return result.status === "ok" ? "found" : result.status === "api_error" && result.apiCode === 100 && result.apiSubcode === 33 ? "not_found" : "unavailable";
  },
  publicPage: async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000),
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)", "Accept-Language": "ko-KR,ko;q=0.9" } });
    return { status: response.status, html: (await response.text()).slice(0, 4_000_000) };
  },
  now: Date.now,
};
const WINDOW_BEFORE_MS = 10 * 60_000, WINDOW_AFTER_MS = 3 * 3_600_000, MAX_PAGES = 20;

/** `record --draft ID --owner-user ID --owner-text TEXT --owner-at ISO [--execute]`: checks, then (with --execute) records once.
 * It only settles the account's current unresolved attempt when its own fresh reads find the post nowhere; it never publishes.
 * `record-deleted` (same flags) records that the owner deleted a published deal whose own Graph media ID now reads as gone. */
export async function runPublicationAbsence(args: readonly string[], ports: AbsencePorts = defaults): Promise<AbsenceResult> {
  const refuse = (reason: string): AbsenceResult => ({ code: 1, value: { status: "refused", reason } });
  const { values, positionals } = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: {
    draft: { type: "string" }, "owner-user": { type: "string" }, "owner-text": { type: "string" }, "owner-at": { type: "string" },
    execute: { type: "boolean", default: false } } });
  const draftId = values.draft, userId = values["owner-user"], text = values["owner-text"], at = values["owner-at"];
  const verb = positionals[0];
  if (positionals.length !== 1 || (verb !== "record" && verb !== "record-deleted") || !draftId || !userId || !text?.trim() || !at || !Number.isFinite(Date.parse(at))) {
    return refuse("invalid_arguments");
  }
  const env = await ports.environment();
  if (!(env["SNS_REVIEW_OWNER_ID"] ?? "").split(",").map(id => id.trim()).includes(userId)) return refuse("owner");
  const store = createNormalPostStore(ports.dataDir, env["THREADS_USER_ID"] ?? "");
  const snapshot = await store.read(), draft = snapshot.drafts.find(item => item.id === draftId);
  if (draft === undefined) return refuse("unknown_draft");
  if (verb === "record-deleted") return recordDeleted({ draft, store, env, ports, userId, text, at: new Date(at).toISOString(), execute: values.execute });
  const plan = planNormalPost(snapshot, draft.persona ?? "eunji");
  if (plan.status !== "unresolved" || plan.draftId !== draft.id) return refuse("not_unresolved");
  const dispatch = draft["photoDispatch"], attemptedAt = Date.parse(String(draft.mainAttemptedAt ?? ""));
  const permalink = typeof draft.mainPermalink === "string" ? draft.mainPermalink
    : object(dispatch) && typeof dispatch["permalink"] === "string" ? dispatch["permalink"] : null;
  const code = permalink === null ? undefined : /\/post\/([\w-]+)$/.exec(permalink)?.[1];
  const dispatchedId = typeof draft.mainId === "string" ? draft.mainId : object(dispatch) && typeof dispatch["postId"] === "string" ? dispatch["postId"] : null;
  if (!Number.isFinite(attemptedAt) || permalink === null || code === undefined || dispatchedId === null || !/^\d{1,64}$/.test(dispatchedId)) {
    return refuse("no_attempt_evidence");
  }
  const windowStart = attemptedAt - WINDOW_BEFORE_MS, windowEnd = attemptedAt + WINDOW_AFTER_MS;
  let after: string | undefined, scanned = 0, covered = false;
  for (let page = 0; page < MAX_PAGES && !covered; page++) {
    const result = await ports.ownPosts(env, after);
    if (result.status !== "ok") return refuse("graph_unavailable");
    for (const post of result.value.data) {
      scanned++;
      if (post.text === draft.main || (post.permalink ?? "").includes(`/post/${code}`)) return refuse("public_match");
      if (Date.parse(post.timestamp ?? "") < windowStart) covered = true;
    }
    after = result.value.after;
    if (after === undefined || result.value.data.length === 0) covered = true;
  }
  if (!covered) return refuse("scan_incomplete");
  const lookup = await ports.graphObject(env, dispatchedId);
  if (lookup === "found") return refuse("public_match");
  if (lookup === "unavailable") return refuse("graph_unavailable");
  const page = await ports.publicPage(permalink);
  // A logged-out visit can get Threads' generic login page; only the post's own text or its own og:url means the page rendered the post.
  const ogUrl = /<meta[^>]*property="og:url"[^>]*content="([^"]*)"/.exec(page.html)?.[1] ?? "";
  if (page.html.includes(draft.main) || ogUrl.includes(`/post/${code}`)) return refuse("public_page_shows_post");
  const checkedAt = new Date(ports.now()).toISOString();
  const absence: PublicationAbsence = { version: 1, decision: { source: isSlackUserId(userId) ? "slack-owner" : "telegram-owner", userId, text, at: new Date(at).toISOString() },
    evidence: { checkedAt, source: "threads-graph-own-posts", windowStart: new Date(windowStart).toISOString(), windowEnd: new Date(windowEnd).toISOString(),
      scanned, exactMatches: 0, permalink, publicPage: { status: page.status, hasPostText: false }, dispatchedPost: { id: dispatchedId, found: false } } };
  if (!publicationAbsenceValid(absence)) return refuse("invalid_evidence");
  if (!values.execute) return { code: 0, value: { status: "planned", draftId, absence } };
  if (!(await store.lock())) return refuse("busy");
  try {
    const current = (await store.read()).drafts.find(item => item.id === draftId);
    if (current === undefined || JSON.stringify(current) !== JSON.stringify(draft)) return refuse("draft_changed");
    await store.save({ ...current, publicationAbsence: absence }, current);
  } finally { await store.unlock(); }
  return { code: 0, value: { status: "recorded", draftId, absence } };
}

async function recordDeleted(input: { readonly draft: NormalDraft; readonly store: ReturnType<typeof createNormalPostStore>;
  readonly env: Readonly<Record<string, string>>; readonly ports: AbsencePorts; readonly userId: string; readonly text: string;
  readonly at: string; readonly execute: boolean }): Promise<AbsenceResult> {
  const refuse = (reason: string): AbsenceResult => ({ code: 1, value: { status: "refused", reason } });
  const { draft, store, ports } = input, mediaId = draft.graphDispatch?.mediaId;
  if (draft.normalTheme !== DEAL_THEME || draft.status !== "published" || mediaId === undefined) return refuse("not_published_deal");
  const prior = draft.ownerDeleted;
  if (prior !== undefined) {
    return prior.ownerUserId === input.userId && prior.ownerText === input.text && prior.at === input.at && prior.mediaId === mediaId
      ? { code: 0, value: { status: "already_recorded", draftId: draft.id, ownerDeleted: prior } } : refuse("already_recorded");
  }
  const lookup = await ports.graphObject(input.env, mediaId);
  if (lookup === "found") return refuse("public_match");
  if (lookup === "unavailable") return refuse("graph_unavailable");
  const record: OwnerDeleted = { version: 1, at: input.at, ownerUserId: input.userId, ownerText: input.text,
    verifiedAt: new Date(ports.now()).toISOString(), mediaId };
  if (!ownerDeletedValid(record)) return refuse("invalid_evidence");
  if (!input.execute) return { code: 0, value: { status: "planned", draftId: draft.id, ownerDeleted: record } };
  if (!(await store.lock())) return refuse("busy");
  try {
    const current = (await store.read()).drafts.find(item => item.id === draft.id);
    if (current === undefined || JSON.stringify(current) !== JSON.stringify(draft)) return refuse("draft_changed");
    await store.save({ ...current, ownerDeleted: record }, current);
  } finally { await store.unlock(); }
  return { code: 0, value: { status: "recorded", draftId: draft.id, ownerDeleted: record } };
}

if (import.meta.main) {
  const result = await runPublicationAbsence(Bun.argv.slice(2));
  console.log(JSON.stringify(result.value));
  process.exitCode = result.code;
}
