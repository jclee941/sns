// GitHub is an alert destination, never an authority to retry SNS effects.
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { dirname } from "node:path";
import { acquireFileLock } from "../config/file-lock";
import type { HealthFinding, HealthResult } from "./health-types";
import { JOBS } from "./scheduler";
import { isRecord as object } from "../config/record";
import { KST_OFFSET_MS } from "../config/kst";
import { causeKorean, jobLabel } from "./alert-korean";

export const ERROR_REPOSITORY = "jclee941/sns";
export const COMMENT_INTERVAL = 6 * 3_600_000, RESOLVE_AFTER = 24 * 3_600_000, REOPEN_WITHIN = 7 * RESOLVE_AFTER;
const OBSERVATION_GAP = 15 * 60_000;
/** A job's own clean latest outcomes close its job-scoped issues after this long, without waiting for every other evidence source. */
export const RECOVERY_AFTER = 60 * 60_000;
export const ISSUE_MARKER = /<!-- sns-auto-error:v1:([a-f0-9]{64}) -->/;
const time = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Defense in depth for diagnostics. Public issues additionally use only the structured projection below;
 * arbitrary prose (including names, addresses and post text) is never published. */
export function redactErrorText(text: string, secrets: readonly string[] = []): string {
  let clean = text;
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) clean = clean.split(secret).join("[redacted]");
  return clean
    .replace(/(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=][^\r\n]*/gi, "[redacted-header]")
    .replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, "[redacted-url]")
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[redacted-auth]")
    .replace(/\b(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|session|csrf|username|user_id|account_id|email|phone)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s;,]+)/gi, "[redacted-field]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|\d{6,}:[A-Za-z0-9_-]{20,})\b/g, "[redacted-token]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
    .replace(/@[A-Za-z0-9_.]+/g, "[redacted-user]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[redacted-ip]")
    .replace(/(?:\+?\d[\d ().-]{7,}\d)/g, "[redacted-number]")
    .replace(/(?:\/[^\s:'"]+)+/g, "[redacted-path]")
    .replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 2000);
}

export function normalizeErrorReason(text: string): string {
  return redactErrorText(text
    .replace(/\b(?:(?:run|request|draft|trace|correlation|account|user|item|product)[_-]?)?id["']?\s*[:=]\s*["']?[a-z0-9_.:-]+["']?/gi, "<id>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<id>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?\b/g, "<time>"))
    .replace(/\[redacted-number\]/g, "<n>").replace(/[+-]?\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ").trim().toLowerCase();
}

export interface PublicFinding {
  readonly kind: HealthFinding["kind"];
  readonly job: string;
  readonly reason: string;
  readonly fingerprint: string;
}
const kinds = ["job_failure", "review_mismatch", "stale_card_claim", "stale_deal_claim", "stale_outcome",
  "deferred_streak", "deal_slot_empty", "post_slot_missed", "repeated_generation_failure", "reply_starvation",
  "publish_media_unavailable", "evidence_unavailable"] as const;
const errors = ["none", "spawn_failed", "child_wait_failed", "admission_stream_failed", "outcome_stream_failed"];
/** Existing details mix IDs and provider data. Parse only known templates, and reconstruct public text.
 * In particular, never place finding.id or the original detail in a GitHub body or a model prompt. */
export function publicFinding(finding: HealthFinding): PublicFinding {
  const prefix = finding.detail.split(":")[0]!;
  let job = Object.hasOwn(JOBS, prefix) ? prefix : "health";
  let reason: string;
  switch (finding.kind) {
    case "job_failure": {
      const exit = /; exit=(-?\d+|null);/.exec(finding.detail)?.[1] ?? "unknown";
      const timeout = /; timedOut=(true|false);/.exec(finding.detail)?.[1] ?? "unknown";
      const rawError = /; error=(.*)$/.exec(finding.detail)?.[1] ?? "unknown";
      const error = errors.includes(rawError) ? rawError :
        `redacted_error_${createHash("sha256").update(normalizeErrorReason(rawError)).digest("hex").slice(0, 12)}`;
      reason = `consecutive failures; exit=${exit}; timedOut=${timeout}; error=${error}`;
      break;
    }
    case "review_mismatch":
      reason = finding.detail.endsWith(": account_mismatch") ? "account_mismatch" : "bot_mismatch"; break;
    case "stale_outcome": reason = "no finished run beyond schedule and timeout"; break;
    case "deferred_streak": reason = "consecutive runs deferred on a busy lock"; break;
    case "stale_card_claim": job = "card-news"; reason = "claimed request without a draft; outcome unknown"; break;
    case "stale_deal_claim": job = "deal-generate"; reason = "claimed request without a draft; outcome unknown"; break;
    case "deal_slot_empty": job = "deal-collect"; reason = "two collection runs without a batch"; break;
    case "post_slot_missed": reason = "scheduled daily post neither published nor rejected by its deadline"; break;
    case "repeated_generation_failure": reason = "same generation failure repeated within one KST day"; break;
    case "reply_starvation": job = "comments"; reason = "comment likes without incoming replies in the observation window"; break;
    // `approved-post` is the continuous watcher rather than a `JOBS` key; `parseIssueFinding` requires a `JOBS` key.
    case "publish_media_unavailable": job = "health"; reason = "public media url unavailable before graph publish"; break;
    case "evidence_unavailable":
      if (finding.detail.startsWith("Card requests")) job = "card-news";
      if (finding.detail.startsWith("Deal requests")) job = "deal-generate";
      if (finding.detail.startsWith("Reciprocity journal")) job = "comments";
      reason = "evidence missing unreadable or account binding mismatched"; break;
  }
  // Numeric detail is observation data, never issue identity, including a changing exit/count.
  const fingerprint = createHash("sha256").update(JSON.stringify([finding.kind, job, normalizeErrorReason(reason)])).digest("hex");
  return { kind: finding.kind, job, reason, fingerprint };
}
const KIND_LABELS: Record<HealthFinding["kind"], string> = {
  job_failure: "연속 실패", review_mismatch: "검토 버튼 연결 불일치", stale_card_claim: "카드뉴스 요청 결과 없음",
  stale_deal_claim: "특가 요청 결과 없음", stale_outcome: "실행 멈춤", deferred_streak: "계속 순서 대기",
  deal_slot_empty: "특가 수집 결과 없음", post_slot_missed: "예약 글 게시 안 됨",
  repeated_generation_failure: "생성 반복 실패", reply_starvation: "답글 끊김",
  publish_media_unavailable: "공개 이미지 경로 차단", evidence_unavailable: "점검 기록 없음",
};
/** Plain Korean meaning of the structured reason; the machine reason itself stays only in the issue's finding marker. */
function reasonMeaning(finding: PublicFinding): string {
  switch (finding.kind) {
    case "job_failure": {
      const field = (name: string) => new RegExp(`(?:^|; )${name}=([^;]*)`).exec(finding.reason)?.[1];
      const error = field("error");
      if (field("timedOut") === "true") return "제한 시간을 넘겨 강제 종료됨";
      if (field("exit") === "75") return "다른 작업이 잠금을 오래 잡고 있음";
      if (error?.startsWith("redacted_error_")) return "스케줄러가 오류를 기록함 (내용은 가림)";
      return causeKorean([error]) ?? "작업이 오류로 끝남";
    }
    case "review_mismatch": return causeKorean([finding.reason]) ?? "다른 계정이나 봇에 연결됨";
    case "stale_outcome": return "실행 간격과 제한 시간이 지나도록 끝난 실행이 없음";
    case "deferred_streak": return "다른 작업이 잠금을 쓰는 중이라 여러 번 연속 건너뜀";
    case "stale_card_claim": case "stale_deal_claim": return "요청을 가져갔지만 초안이 없어 생성 결과를 알 수 없음";
    case "deal_slot_empty": return "수집을 2번 했지만 특가 묶음이 나오지 않음";
    case "post_slot_missed": return "오늘 글이 마감까지 게시도 거절도 되지 않음";
    case "repeated_generation_failure": return "오늘 같은 원인으로 생성이 여러 번 실패함";
    case "reply_starvation": return "댓글 좋아요는 성공하는데 답글이 하나도 없음";
    case "publish_media_unavailable": return "게시할 공개 이미지 주소에 연속으로 접근하지 못해 게시가 막힘";
    case "evidence_unavailable": return "점검 기록이 없거나 읽을 수 없거나 다른 계정 것임";
    default: { const impossible: never = finding.kind; return impossible; }
  }
}
const kstStamp = (at: number) => `${new Date(at + KST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")} KST`;
/** Korean title: plain meaning first, no machine codes. Legacy English titles stay parseable by `issueScope`. */
const issueTitle = (finding: PublicFinding): string => `[자동 오류] ${jobLabel(finding.job)} · ${KIND_LABELS[finding.kind]}`;
export function issueBody(finding: PublicFinding, at: number, count: number): string {
  return `<!-- sns-auto-error:v1:${finding.fingerprint} -->\n<!-- sns-finding:${JSON.stringify(finding)} -->\n` +
    `**무엇이**: ${jobLabel(finding.job)} · ${KIND_LABELS[finding.kind]}\n**처음 관찰**: ${kstStamp(at)}\n` +
    `**원인**: ${reasonMeaning(finding)}\n**관찰 횟수**: 상태 점검 ${count}회 (실행 시도 횟수가 아님)\n` +
    "**다음**: 사람 확인 필요. 이 이슈에는 가린 정보만 담음. 비공개 기록은 기존 운영 경로로 확인하고, " +
    "진단하려고 미확인 작업을 다시 실행하거나 제공자 대기를 풀거나 계정 연결을 바꾸거나 글을 게시하지 말 것.";
}
/** Recovery scope of an open issue: its structured finding, else the kind and job in the title this module wrote.
 * Issues opened before the structured comment existed (or whose finding no longer parses) still close once their job runs clean. */
function issueScope(issue: GithubIssue): { readonly job: string } | null {
  const parsed = parseIssueFinding(issue.body ?? "");
  if (parsed) return parsed;
  const title = /^\[auto-error\] (\w+) ([a-z0-9-]+):/.exec(issue.title);
  return title && (kinds as readonly string[]).includes(title[1]!) && Object.hasOwn(JOBS, title[2]!) ? { job: title[2]! } : null;
}
export function parseIssueFinding(body: string): PublicFinding | null {
  const marker = ISSUE_MARKER.exec(body), json = /<!-- sns-finding:(\{[^\n]+\}) -->/.exec(body);
  if (!marker || !json) return null;
  try {
    const v: unknown = JSON.parse(json[1]!);
    if (!object(v) || !kinds.includes(v["kind"] as HealthFinding["kind"]) ||
      typeof v["job"] !== "string" || !Object.hasOwn(JOBS, v["job"]) || typeof v["reason"] !== "string" ||
      v["reason"].length > 300 || !/^[a-zA-Z0-9 _;=,-]+$/.test(v["reason"]) || v["fingerprint"] !== marker[1]) return null;
    const hash = createHash("sha256").update(JSON.stringify([v["kind"], v["job"], normalizeErrorReason(v["reason"])])).digest("hex");
    return hash === marker[1] ? v as unknown as PublicFinding : null;
  } catch { return null; }
}

export interface GithubIssue {
  number: number;
  state: "open" | "closed";
  body: string | null;
  title: string;
  created_at: string;
  closed_at: string | null;
  labels: readonly { name: string }[];
  user: { login: string };
  pull_request?: unknown;
}
export interface GithubComment { id: number; body: string; created_at: string }
export interface GithubPort {
  request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T>;
}
export function githubClient(token: string, fetcher: typeof fetch = fetch, signal?: AbortSignal): GithubPort {
  if (!token) throw new Error("github_token_missing");
  return {
    async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
      if (!path.startsWith("/") || path.includes("..")) throw new Error("invalid_github_path");
      const response = await fetcher(`https://api.github.com/repos/${ERROR_REPOSITORY}${path}`, {
        method, redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28", "content-type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
      // Never include a URL, response body or thrown transport detail in a public diagnostic.
      if (!response.ok) throw new Error(`github_http_${response.status}`);
      return await response.json() as T;
    },
  };
}
export async function githubPages<T>(github: GithubPort, path: string): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const batch = await github.request<T[]>("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("invalid_github_list");
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

/** REST inventory, never search. Old open issues must not disappear behind a seven-day `since`
 * filter. Callers apply the closed-issue recurrence window after complete label pagination. */
export async function listErrorIssues(github: GithubPort): Promise<GithubIssue[]> {
  return (await githubPages<GithubIssue>(github, "/issues?labels=auto-error&state=all&sort=created&direction=asc"))
    .filter(issue => !issue.pull_request)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number);
}

interface Incident {
  count: number;
  lastSeen: number;
  issue?: number;
  missingSince?: number;
  /** First observation of the issue's job running clean; cleared by any other observation. */
  healthySince?: number;
  commentAt?: number;
  /** A crash or lost creation response cannot authorize another issue. Reconcile by marker first. */
  createReserved?: boolean;
  resolvedComment?: boolean;
  reopenPending?: boolean;
}
interface IssueLedger { version: 1; observedAt: number; incidents: Record<string, Incident> }
async function loadLedger(path: string): Promise<IssueLedger> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { version: 1, observedAt: 0, incidents: {} };
    throw error;
  }
  if (!object(raw) || raw["version"] !== 1 || !time(raw["observedAt"]) || !object(raw["incidents"])) throw new Error("invalid_issue_ledger");
  for (const [key, entry] of Object.entries(raw["incidents"])) {
    if (!/^[a-f0-9]{64}$/.test(key) || !object(entry) || !time(entry["count"]) || !time(entry["lastSeen"]) ||
      ["issue", "missingSince", "healthySince", "commentAt"].some(k => entry[k] !== undefined && !time(entry[k])) ||
      ["createReserved", "resolvedComment", "reopenPending"].some(k => entry[k] !== undefined && typeof entry[k] !== "boolean"))
      throw new Error("invalid_issue_ledger");
  }
  return raw as unknown as IssueLedger;
}
async function saveLedger(path: string, ledger: IssueLedger) {
  await writeFileAtomic(path, JSON.stringify(ledger) + "\n", { sync: "file+dir" });
}

/** One local writer; exhaustive REST lists avoid search-index lag. Every non-idempotent write is reserved
 * before dispatch. Missing/corrupt health evidence never counts toward the 24-hour recovery window. */
export async function syncErrorIssues(result: HealthResult, path: string, github: GithubPort): Promise<"synced" | "busy"> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = await acquireFileLock(`${path}.flock`, { wait: false });
  if (!lock) return "busy";
  try {
    const ledger = await loadLedger(path), now = result.at;
    if (!time(now) || now <= ledger.observedAt) return "synced";
    const previousObservation = ledger.observedAt;
    const findings = new Map(result.findings.map(f => { const safe = publicFinding(f); return [safe.fingerprint, safe]; }));
    const complete = !result.findings.some(f => f.kind === "evidence_unavailable") && result.status !== "error";
    ledger.observedAt = now;
    for (const [key] of findings) {
      const entry = ledger.incidents[key] ??= { count: 0, lastSeen: now };
      entry.count++; entry.lastSeen = now;
      delete entry.missingSince; delete entry.healthySince; delete entry.resolvedComment;
    }
    // Persist sightings even when GitHub is unavailable. Unknown observations are never healthy.
    for (const [key, entry] of Object.entries(ledger.incidents)) {
      if (findings.has(key)) continue;
      if (!complete) delete entry.missingSince;
      else if (entry.missingSince === undefined || now - previousObservation > OBSERVATION_GAP) entry.missingSince = now;
    }
    await saveLedger(path, ledger);
    const healthyJobs = new Set(result.healthyJobs ?? []);
    const issues = await listErrorIssues(github);
    const matching = (rows: readonly GithubIssue[], key: string) => rows.filter(issue =>
      ISSUE_MARKER.exec(issue.body ?? "")?.[1] === key &&
      (issue.state === "open" || issue.closed_at && now - Date.parse(issue.closed_at) <= REOPEN_WITHIN));
    for (const issue of issues.filter(issue => issue.state === "open")) {
      const key = ISSUE_MARKER.exec(issue.body ?? "")?.[1];
      if (key && !ledger.incidents[key]) ledger.incidents[key] = { count: 0, lastSeen: now, issue: issue.number,
        ...(complete ? { missingSince: now } : {}) };
    }
    for (const [key, entry] of Object.entries(ledger.incidents)) {
      let matches = matching(issues, key);
      let issue = matches.find(i => i.state === "open") ?? matches.at(-1);
      const finding = findings.get(key);
      let appearedBeforeCreate = false;
      if (!issue && entry.issue !== undefined) {
        // A confirmed issue number is stronger evidence than an incomplete/stale list response.
        // A failed direct read or edited marker must stop, never silently authorize another POST.
        const known = await github.request<GithubIssue>("GET", `/issues/${entry.issue}`);
        if (ISSUE_MARKER.exec(known.body ?? "")?.[1] !== key) throw new Error("issue_marker_changed");
        if (matching([known], key).length) { issue = known; matches = [known]; }
      }
      // This second complete REST list is deliberately immediately before the durable POST reservation.
      // A manual/other producer's newly visible issue is adopted rather than creating another.
      if (finding && !issue && !entry.createReserved) {
        matches = matching(await listErrorIssues(github), key);
        issue = matches.find(i => i.state === "open") ?? matches.at(-1);
        appearedBeforeCreate = issue !== undefined;
      }
      if (issue) {
        entry.issue = issue.number;
        delete entry.createReserved;
      }
      const managed = issue?.state === "open" ? issueScope(issue) : null;
      if (!finding && managed && healthyJobs.has(managed.job)) entry.healthySince ??= now;
      else delete entry.healthySince;
      if (finding) {
        if (!issue) {
          if (entry.createReserved) continue;
          entry.createReserved = true;
          entry.commentAt = now;
          await saveLedger(path, ledger);
          issue = await github.request<GithubIssue>("POST", "/issues", {
            title: issueTitle(finding),
            body: issueBody(finding, now, entry.count), labels: ["auto-error"],
          });
          entry.issue = issue.number;
          delete entry.createReserved;
        } else {
          const reopening = issue.state === "closed";
          if (reopening) {
            // Remember the required recurrence comment even if the idempotent PATCH response is lost.
            entry.reopenPending = true;
            await saveLedger(path, ledger);
            await github.request("PATCH", `/issues/${issue.number}`, { state: "open" });
          }
          const comments = await githubPages<GithubComment>(github, `/issues/${issue.number}/comments`);
          const remoteLast = Math.max(appearedBeforeCreate || matches.length > 1 ? 0 : Date.parse(issue.created_at), ...comments
            .filter(c => c.body.includes("<!-- sns-auto-error-occurrence -->")).map(c => Date.parse(c.created_at)));
          if (entry.reopenPending || now - Math.max(entry.commentAt ?? 0, remoteLast) >= COMMENT_INTERVAL) {
            const reopened = entry.reopenPending;
            delete entry.reopenPending;
            entry.commentAt = now;
            await saveLedger(path, ledger);
            await github.request("POST", `/issues/${issue.number}/comments`, {
              body: `<!-- sns-auto-error-occurrence -->\n${reopened ? "다시 열림: 7일 안에 같은 문제가 또 생김. " : ""}` +
                `관찰 ${entry.count}회 · 최근 ${kstStamp(now)}.`,
            });
          }
        }
      } else if (issue?.state === "open" && (entry.missingSince !== undefined && now - entry.missingSince >= RESOLVE_AFTER ||
        entry.healthySince !== undefined && now - entry.healthySince >= RECOVERY_AFTER)) {
        const complete24h = entry.missingSince !== undefined && now - entry.missingSince >= RESOLVE_AFTER;
        if (!entry.resolvedComment) {
          entry.resolvedComment = true;
          await saveLedger(path, ledger);
          await github.request("POST", `/issues/${issue.number}/comments`, {
            body: complete24h ? "<!-- sns-auto-error-resolved -->\n해결됨: 24시간 넘게 모든 상태 점검에서 보이지 않음."
              : "<!-- sns-auto-error-resolved -->\n해결됨: 이 작업의 최근 실행이 1시간 넘게 정상.",
          });
        }
        await github.request("PATCH", `/issues/${issue.number}`, { state: "closed", state_reason: "completed" });
      }
      await saveLedger(path, ledger);
    }
    return "synced";
  } finally { await lock.close(); }
}
