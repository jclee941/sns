import { mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { dirname } from "node:path";
import { ExchangeDeadline } from "./exchange-budget";
import type { BrowserCandidate, BrowserResult, DiscoveryFilter, ThreadsBrowser } from "./browser";
import { isRecord as object } from "../config/record";

const DAY = 86_400_000;
export const QUALITY_THRESHOLDS = {
  sample: 50, minimumPosts: 6, duplicateFraction: 0.6, regularPosts: 12,
  regularTolerance: 0.1, regularFraction: 0.9, regularSpan: 18 * 3_600_000, cadenceWindow: DAY,
  burstPosts: 12, burstWindow: 60_000,
  followingOutlier: 2000, followingRatio: 50, minimumFamilies: 3,
  declaredFamilies: 2, personalPosts: 3, minimumTextLength: 12, personalTextLength: 25,
  genericFraction: 0.8, cacheLimit: 1000, unknownScore: 50, humanScore: 80, signalPenalty: 15,
} as const;
export const QUALITY_TTL = { human: 7 * DAY, likely_automated: 3 * DAY, unknown: DAY } as const;
const PROFILE_UNAVAILABLE_TTL = 30 * 60_000;
const REASONS = ["automation_declared", "repeated_text", "repeated_invitation", "regular_cadence",
  "burst_cadence", "generic_bait", "following_outlier", "commercial_promo",
  "varied_personal_posts", "insufficient_evidence", "profile_unavailable"] as const;
export type QualityReason = typeof REASONS[number];
export type AccountQuality = {
  readonly verdict: keyof typeof QUALITY_TTL;
  /** 0 is strongest automation evidence, 100 strongest personal evidence; 50 is unknown. */
  readonly score: number;
  readonly reasons: readonly QualityReason[];
};
export type QualityPost = { readonly id: string; readonly text: string; readonly publishedAt?: number; readonly original?: boolean };
export type AccountQualityEvidence = {
  readonly bio?: string;
  readonly followers?: number;
  readonly following?: number;
  readonly posts?: readonly QualityPost[];
};
export type QualityTarget = { readonly username: string; readonly webActorId?: string };
export type QualityCacheEntry = AccountQuality & { readonly authorId: string; readonly assessedAt: number };
export type QualityCache = {
  read(): Promise<readonly QualityCacheEntry[]>;
  save(entries: readonly QualityCacheEntry[]): Promise<void>;
};
const qualityTtl = (value: AccountQuality) => value.reasons.includes("profile_unavailable")
  ? PROFILE_UNAVAILABLE_TTL : QUALITY_TTL[value.verdict];
const normalize = (text: string) => text.toLowerCase().replace(/https?:\/\/\S+/g, " ").replace(/[\s\p{P}\p{S}\d]+/gu, "");
const bait = (text: string) => /스하리|반하리|맞팔|follow\s*(?:back|for\s*follow)|소통.*(?:환영|가요)|좋아요.*(?:반사|답방)/i.test(text);
const personal = (text: string) => /(?:오늘|어제|우리|저는|나는|제가|내가|퇴근|출근|점심|아침|엄마|아빠|아이|산책|주말|내\s|my\s|I\s)/i.test(text);
const COMMERCIAL_BIO = /쿠팡\s*파트너스|일정액의\s*수수료|핫딜\s*(?:공유|모음|추천|알림|채널|정보)|특가\s*(?:공유|모음|추천|알림|채널|정보)|최저가\s*(?:공유|모음|추천|알림)|사주\s*(?:상담|풀이|감정|봐드)|타로\s*(?:상담|리딩|봐드)|신점\s*상담|마케팅\s*(?:대행|문의|컨설팅)|협찬\s*문의|광고\s*문의|제휴\s*문의|공동구매\s*(?:문의|진행|오픈)|공구\s*(?:문의|진행|오픈)|부업\s*(?:문의|모집|안내)|재택\s*부업|수익\s*화\s*(?:강의|코칭|컨설팅)|리딩방|선물\s*리딩|체험단\s*모집|계정\s*육성\s*대행|팔로워\s*(?:늘리기|판매|구매)|링크\s*클릭.*(?:수수료|적립)|알리\s*어필리에이트|스마트스토어\s*(?:운영|문의|대표)|비즈니스\s*문의|비즈\s*문의/i;
export const isCommercialPromoBio = (bio: string): boolean => COMMERCIAL_BIO.test(bio);
/** Pure reciprocity-bait farms and mass-follow spam accounts stay excluded from proactive discovery while keeping inbound untouched. */
export const isLowQualityDiscoveryAccount = (quality: Pick<AccountQuality, "reasons">): boolean =>
  quality.reasons.includes("generic_bait") || quality.reasons.includes("following_outlier");

/** Text style alone never establishes automation, nor does an exchange invitation. */
export function assessAccountQuality(evidence: AccountQualityEvidence): AccountQuality {
  const t = QUALITY_THRESHOLDS, reasons: QualityReason[] = [], families = new Set<string>();
  const add = (reason: QualityReason, family: string) => { reasons.push(reason); families.add(family); };
  const posts = [...new Map((evidence.posts ?? []).slice(0, t.sample).map(p => [p.id, p])).values()];
  const originals = posts.filter(p => p.original !== false && p.text.trim().length > 0);
  const bio = evidence.bio ?? "";
  const deniesAutomation = /(?:not|no|non[- ]?|anti[- ]?).{0,12}(?:ai|bot|automat)|(?:봇|자동화|ai).{0,10}(?:아님|아니|안\s)/i.test(bio);
  if (!deniesAutomation &&
    /(?:\b(?:automated|automation)\s+(?:account|bot|posts?|posting)\b|\b(?:account|posts?).{0,12}(?:automated|auto[- ]?generated)\b|\bai[\s_-]*(?:bot|agent|account)\b|\bbot[\s_-]*account\b|자동화\s*(?:계정|봇)|자동\s*(?:게시|포스팅)|인공지능\s*(?:계정|봇)|AI로\s*운영)/i.test(bio))
    add("automation_declared", "declaration");
  const texts = originals.map(p => normalize(p.text)).filter(text => text.length >= t.minimumTextLength);
  const unique = new Set(texts);
  if (texts.length >= t.minimumPosts && 1 - unique.size / texts.length >= t.duplicateFraction)
    add("repeated_text", "repetition");
  const invitations = originals.filter(p => bait(p.text));
  const invitationTexts = invitations.map(p => normalize(p.text));
  if (invitations.length >= t.minimumPosts &&
    1 - new Set(invitationTexts).size / invitations.length >= t.duplicateFraction)
    add("repeated_invitation", "repetition");
  const observedTimes = originals.flatMap(p => p.publishedAt === undefined ? [] : [p.publishedAt]).sort((a, b) => a - b);
  const times = observedTimes.filter(time => time >= (observedTimes.at(-1) ?? 0) - t.cadenceWindow);
  if (times.length >= t.regularPosts) {
    const gaps = times.slice(1).map((time, i) => time - times[i]!);
    const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
    if (times.at(-1)! - times[0]! >= t.regularSpan && mean > 0 &&
      gaps.filter(gap => Math.abs(gap - mean) <= mean * t.regularTolerance).length / gaps.length >= t.regularFraction)
      add("regular_cadence", "cadence");
    if (times.some((time, i) => i >= t.burstPosts - 1 && time - times[i - t.burstPosts + 1]! <= t.burstWindow))
      add("burst_cadence", "cadence");
  }
  if (originals.length >= t.minimumPosts && invitations.length / originals.length >= t.genericFraction &&
    originals.filter(p => !personal(p.text)).length / originals.length >= t.genericFraction) add("generic_bait", "content");
  if (evidence.following !== undefined && evidence.followers !== undefined &&
    evidence.following >= t.followingOutlier && evidence.following / Math.max(1, evidence.followers) >= t.followingRatio)
    add("following_outlier", "counts");
  if (isCommercialPromoBio(bio)) reasons.push("commercial_promo");
  if (families.size >= t.minimumFamilies || families.has("declaration") && families.size >= t.declaredFamilies)
    return { verdict: "likely_automated", score: Math.max(0, t.unknownScore - families.size * t.signalPenalty), reasons };
  if (families.size === 0 && reasons.length === 0 &&
    originals.filter(p => personal(p.text) && !bait(p.text) && p.text.length >= t.personalTextLength).length >= t.personalPosts &&
    unique.size === texts.length && texts.length >= t.personalPosts) {
    return { verdict: "human", score: t.humanScore, reasons: ["varied_personal_posts"] };
  }
  return { verdict: "unknown", score: t.unknownScore, reasons: reasons.length ? reasons : ["insufficient_evidence"] };
}

export function parseQualityCache(value: unknown, accountId: string): readonly QualityCacheEntry[] | null {
  if (!object(value) || Object.keys(value).length !== 3 || value.version !== 1 || value.accountId !== accountId ||
    !Array.isArray(value.entries) || value.entries.length > QUALITY_THRESHOLDS.cacheLimit) return null;
  const result: QualityCacheEntry[] = [], seen = new Set<string>();
  for (const entry of value.entries) {
    if (!object(entry) || Object.keys(entry).length !== 5 || typeof entry.authorId !== "string" ||
      !/^(?:[1-9]\d{0,63}|username:[a-z0-9._]{1,30})$/.test(entry.authorId) || seen.has(entry.authorId) ||
      !Number.isSafeInteger(entry.assessedAt) || (entry.assessedAt as number) < 0 ||
      typeof entry.verdict !== "string" || !Object.hasOwn(QUALITY_TTL, entry.verdict) ||
      !Number.isInteger(entry.score) || (entry.score as number) < 0 || (entry.score as number) > 100 ||
      !Array.isArray(entry.reasons) || entry.reasons.length < 1 || entry.reasons.length > REASONS.length ||
      new Set(entry.reasons).size !== entry.reasons.length || entry.reasons.some(r => !REASONS.includes(r))) return null;
    seen.add(entry.authorId);
    result.push(entry as QualityCacheEntry);
  }
  return result;
}
export function createQualityCache(path: string, accountId: string): QualityCache {
  return {
    async read() {
      try { return parseQualityCache(JSON.parse(await readFile(path, "utf8")), accountId) ?? []; }
      catch { return []; } // Optional read optimization, never effect evidence.
    },
    async save(entries) {
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, entries }) + "\n", { sync: "file+dir" });
      } catch {} // Optional cache; writes are best effort.
    },
  };
}
type QualityPorts = {
  readonly browser: Pick<ThreadsBrowser, "accountQualityEvidence">;
  readonly store: { readonly accountQuality?: QualityCache };
  readonly now: () => number;
};
/** Exclude already-known automated authors before discovery spends its included-result budget.
 * Unseen authors still require canonical reads and the regular quality decision. */
export async function qualityDiscoveryFilter(ports: QualityPorts): Promise<DiscoveryFilter> {
  const entries = await ports.store.accountQuality?.read() ?? [], logged = new Set<string>();
  return target => {
    const authorId = target.webActorId ?? `username:${target.username.toLowerCase()}`, now = ports.now();
    const prior = entries.find(e => e.authorId === authorId && now >= e.assessedAt && (
      e.verdict === "likely_automated" && now - e.assessedAt < QUALITY_TTL.likely_automated ||
      (e.reasons.includes("commercial_promo") || isLowQualityDiscoveryAccount(e)) && now - e.assessedAt < QUALITY_TTL.unknown));
    if (!prior) return true;
    if (!logged.has(authorId)) {
      logged.add(authorId);
      console.error(JSON.stringify({ event: "account_quality", authorId,
        verdict: prior.verdict, score: prior.score, reasons: prior.reasons }));
    }
    return false;
  };
}
const decisions = new WeakMap<object, Map<string, { readonly at: number; readonly decision: Promise<BrowserResult<AccountQuality>> }>>();
/** The native read is optional on legacy transports. Missing evidence remains unknown.
 * Only author metadata is cached; canonical controls and relationship proof are always fresh. */
export async function accountQuality(ports: QualityPorts, target: QualityTarget,
  candidates: readonly BrowserCandidate[] = []): Promise<BrowserResult<AccountQuality>> {
  const authorId = target.webActorId ?? `username:${target.username.toLowerCase()}`;
  let session = decisions.get(ports.browser);
  if (!session) { session = new Map(); decisions.set(ports.browser, session); }
  const remembered = session.get(authorId);
  let decision = remembered && ports.now() >= remembered.at && ports.now() - remembered.at < PROFILE_UNAVAILABLE_TTL
    ? remembered.decision : undefined;
  if (!decision) {
    decision = (async () => {
      const cache = ports.store.accountQuality, now = ports.now(), entries = await cache?.read() ?? [];
      const prior = entries.find(e => e.authorId === authorId && now >= e.assessedAt && now - e.assessedAt < qualityTtl(e));
      if (prior) return { status: "ok" as const, value: { verdict: prior.verdict, score: prior.score, reasons: prior.reasons } };
      const posts = candidates.filter(p => p.username === target.username &&
        (target.webActorId === undefined || p.webActorId === target.webActorId)).map(p => ({
          id: p.id, text: p.text, ...(p.evidence === undefined ? {} : { publishedAt: p.evidence.publishedAt }),
          original: true,
        }));
      let value: AccountQuality = { verdict: "unknown", score: QUALITY_THRESHOLDS.unknownScore, reasons: ["profile_unavailable"] };
      try {
        const found = await ports.browser.accountQualityEvidence?.(target);
        // Identity belongs to the account contract. Other optional profile failures are advisory;
        // native provider waits remain enforced by the adapter on subsequent required reads/effects.
        if (found?.status === "blocked" && found.reason === "identity_mismatch") return found;
        if (found === undefined || found.status === "ok") {
          const evidence = found === undefined ? {} : found.value;
          if (object(evidence) && (evidence.bio === undefined || typeof evidence.bio === "string") &&
            [evidence.followers, evidence.following].every(n => n === undefined || Number.isSafeInteger(n) && n >= 0) &&
            (evidence.posts === undefined || Array.isArray(evidence.posts) && evidence.posts.every(p =>
              object(p) && typeof p.id === "string" && typeof p.text === "string" &&
              (p.publishedAt === undefined || Number.isSafeInteger(p.publishedAt) && (p.publishedAt as number) >= 0) &&
              (p.original === undefined || typeof p.original === "boolean"))))
            value = assessAccountQuality({ ...evidence, posts: [...(evidence.posts ?? []), ...posts] });
        }
      } catch (error) {
        // A spent exchange window is not missing advisory evidence.
        if (error instanceof ExchangeDeadline) throw error;
      }
      await cache?.save([...entries.filter(e => e.authorId !== authorId && now >= e.assessedAt && now - e.assessedAt < qualityTtl(e)),
        { authorId, assessedAt: now, ...value }].slice(-QUALITY_THRESHOLDS.cacheLimit));
      return { status: "ok" as const, value };
    })().then(result => {
      if (result.status === "ok") console.error(JSON.stringify({ event: "account_quality", authorId, ...result.value }));
      return result;
    });
    session.set(authorId, { at: ports.now(), decision });
    if (session.size > QUALITY_THRESHOLDS.cacheLimit) session.delete(session.keys().next().value!);
  }
  return decision;
}
/** Stable order within each quality tier. Only an account identity failure can block advisory ranking. */
export async function rankQualityCandidates(ports: QualityPorts, candidates: readonly BrowserCandidate[]): Promise<
  BrowserResult<readonly { readonly candidate: BrowserCandidate; readonly quality: AccountQuality }[]>> {
  const result: { candidate: BrowserCandidate; quality: AccountQuality }[] = [];
  for (const candidate of candidates) {
    const quality = await accountQuality(ports, candidate, candidates);
    if (quality.status === "blocked") return quality;
    result.push({ candidate, quality: quality.value });
  }
  return { status: "ok", value: result.sort((a, b) =>
    Number(b.quality.verdict === "human") - Number(a.quality.verdict === "human")) };
}
