import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { resolveBrowserAccount } from "../config/personas";
import { isRecord as object } from "../config/record";
import { createCoupangPartnersApi, parsePartnersChannelId, PartnersApiError, partnersCredentials } from "../integrations/coupang-partners-api";
import type { CoupangPartnersApi, PartnersGoldboxProduct } from "../integrations/coupang-partners-api";
import { createNormalPostStore } from "./normal-posts";
import { cardPublicationDay } from "./card-news-policy";
import { discoverAlgumon, ownerLinkListDealSource, resolveDealUrl } from "./deal-algumon";
import type { DealFetch, DiscoveredDeal } from "./deal-algumon";
import { discoverArca, discoverQuasarzone } from "./deal-direct";
import { discoverGoldbox, loadPartnersCatalog } from "./deal-goldbox";
import { discoverJirum } from "./deal-jirum";
import { extractModelCode, partnersDealProduct, SAME_TITLE, titleSimilarity } from "./deal-partners";
import { discoverRuliweb } from "./deal-ruliweb";
import { dealPriorityArm } from "./deal-priority";
import type { PartnersDealPorts } from "./deal-partners";
import { atomicDealJson, COMMUNITY_DEAL_SOURCES, coupangIdentity, DEAL_COMMUNITY_AGING_MS, DEAL_COMMUNITY_MAX_AGE_MS,
  DEAL_ELECTRONICS_PREFERRED_PRICE, DEAL_FAMILY_COOLDOWN_MS, DEFAULT_DEAL_BOARDS, dealBuyerPriority, dealCategoryAllowed,
  dealElectronicsMaxPrice, DealError, isDirectDealBoard, dealImageUrlValid, dealMaxPrice, dealMinPrice, dealProductConflictKeys,
  isBulkDealTitle, isElectronicsDealProduct, isPackAmbiguousConsumable, isPracticalEssentialDeal, isPreferredDealPrice,
  isPreferredElectronicsPrice, isSlowConversionDeal, isSnackDealProduct, nonEssentialDealProduct, saveDealBatch,
  selectDealProducts } from "./deal-source";
import { activeDealSlot, dealGenerationGate, dealPriceChangedIds, freshSlotDealBatch, readReplacementDealBatch }
  from "./deal-publication-policy";
import { lockWithin, SHORT_LOCK_WAIT } from "../review/card-news-requests";
import type { CommunityDealSource, DealProduct, DealDrop, DealDropStage, CoupangIdentity } from "./deal-source";

export interface DealCollectPorts {
  readonly environment: () => Promise<Record<string, string>>;
  readonly processEnv?: Readonly<Record<string, string | undefined>>;
  readonly dataDir: string;
  readonly fetch: DealFetch;
  readonly now: () => number;
  /** Official Partners Open API client, or null when its keys are absent from the process environment. */
  readonly partners: () => CoupangPartnersApi | null;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}
type DealCollectionResult = {
  at: number;
  status: "collected" | "not_enough_historical_low" | "blocked" | "no_action";
  sourceCounts: DealCollectSourceCounts;
  dropReasons: Record<string, number>;
  /** Absent from entries written before 2026-11-29. */
  sourceSummary?: DealCollectSourceSummary;
};
/** Minutes since the community post time when the candidate was checked. */
type DealAgeBucket = "under_60" | "60_180" | "over_180" | "unknown";
type DealAgeCounts = Partial<Record<DealAgeBucket, number>>;
type DealCollectSourceSummary = Partial<Record<DealProduct["source"], {
  discovered: number; selected: number; dropReasons: Record<string, number>;
  /** Age of the selected candidates and of those dropped as `deal_price_gone`. */
  selectedAge: DealAgeCounts; goneAge: DealAgeCounts;
}>>;
const ageBucket = (postedAt: string | null | undefined, now: number): DealAgeBucket => {
  const posted = postedAt ? Date.parse(postedAt) : Number.NaN;
  if (Number.isNaN(posted)) return "unknown";
  const minutes = (now - posted) / 60_000;
  return minutes < 60 ? "under_60" : minutes <= 180 ? "60_180" : "over_180";
};
type DealCollectSourceCounts = Partial<Record<DealProduct["source"], {
  discovered: number; qualified: number; selected: number; dropped: number;
  skipped?: "collection_hourly_limit";
}>>;
/** Search budget, 429 backoff and response cache of the Partners API, shared by every run under the publish lock. */
export const PARTNERS_STATE_FILE = "coupang-partners-api.json";
const COLLECTION_HISTORY_LIMIT = 30;
/** Matches the 30-minute refill schedule while preventing rapid duplicate triggers such as :07 -> :12. */
export const DEAL_COLLECTION_INTERVAL_MS = 25 * 60_000;
/** Cooldown after an HTTP 403 or 429 from a community board. */
export const DEAL_SOURCE_FORBIDDEN_BACKOFF_MS = 6 * 3_600_000;
export { DEAL_COMMUNITY_AGING_MS, DEAL_COMMUNITY_MAX_AGE_MS };
const dealAgeMs = (deal: DiscoveredDeal, now: number): number => deal.postedAt ? now - Date.parse(deal.postedAt) : Number.NaN;
/** Scrape-based community hot-deal sources, each listing its hottest live Coupang posts first. */
const SCRAPE_DEAL_SOURCES = {
  algumon: discoverAlgumon, ruliweb: discoverRuliweb, jirum: discoverJirum, arca: discoverArca, quasarzone: discoverQuasarzone,
} satisfies Record<CommunityDealSource, (fetcher: DealFetch, now: number, minPrice: number) => Promise<readonly DiscoveredDeal[]>>;
const AUTOMATIC_DEAL_SOURCES = [...COMMUNITY_DEAL_SOURCES, "goldbox"] as const;
const DEFAULT_DEAL_SOURCES = [...DEFAULT_DEAL_BOARDS, "goldbox"].join(",");
type AutomaticDealSource = (typeof AUTOMATIC_DEAL_SOURCES)[number];
type SourceBackoffUntil = Partial<Record<CommunityDealSource, number>>;
function modelMatch(aTitle: string, bTitle: string): boolean {
  const codeA = extractModelCode(aTitle)?.toLowerCase(), codeB = extractModelCode(bTitle)?.toLowerCase();
  if (codeA === undefined || codeA !== codeB) return false;
  const words = (text: string) => new Set(
    (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word !== codeA && [...word].length >= 2),
  );
  const left = words(aTitle), right = words(bTitle);
  return [...left].some(word => right.has(word));
}
function sameDeal(a: DiscoveredDeal, b: DiscoveredDeal): boolean {
  if (a.price !== b.price) return false;
  const left = coupangIdentity(a.targetUrl), right = coupangIdentity(b.targetUrl);
  if (left && right) {
    if (left.productId !== right.productId ||
      left.vendorItemId && right.vendorItemId && left.vendorItemId !== right.vendorItemId) return false;
    if (left.itemId && right.itemId) return left.itemId === right.itemId;
  }
  return titleSimilarity(a.title, b.title) >= SAME_TITLE || modelMatch(a.title, b.title);
}
function citationRank(deal: DiscoveredDeal): number {
  const id = coupangIdentity(deal.targetUrl);
  return !id ? 0 : !id.itemId ? 1 : !id.vendorItemId ? 2 : 3;
}
const defaultDataDir = process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR;
const defaults: DealCollectPorts = {
  environment: readEnv, dataDir: defaultDataDir,
  fetch: request => fetch(request), now: Date.now,
  partners: () => {
    // The keys come from the k3s Secret `coupang-partners-api` as process environment, never from runtime.env.
    const credentials = partnersCredentials(process.env);
    return credentials && createCoupangPartnersApi({ credentials, fetch: request => fetch(request), now: Date.now,
      statePath: join(defaultDataDir, PARTNERS_STATE_FILE) });
  },
};
/** Caller runs under the SAME flock as engagement: /state/publish.lock. One collection at a time. */
export async function runDealCollect(args: readonly string[], ports: DealCollectPorts = defaults) {
  const runNow = args.length === 2 && args[1] === "--now";
  const refill = args.length === 2 && args[1] === "--refill";
  if (args[0] !== "run" || (args.length !== 1 && !runNow && !refill))
    return { status: "blocked", reason: "invalid_arguments" } as const;
  let store: ReturnType<typeof createNormalPostStore> | undefined;
  let locked = false;
  const dropped: Partial<Record<DealDropStage, number>> = {};
  const dropDetails: { source: DealProduct["source"]; stage: DealDropStage; reason: string;
    productId?: string; itemId?: string; vendorItemId?: string; candidateIndex?: number }[] = [];
  let candidateIndex: number | undefined;
  let checking: DiscoveredDeal | undefined;
  const sourceCounts: DealCollectSourceCounts = {};
  const goneAge: Partial<Record<DealProduct["source"], DealAgeCounts>> = {};
  const selectedAge: Partial<Record<DealProduct["source"], DealAgeCounts>> = {};
  const postedAtByProduct = new Map<DealProduct, string | null>();
  let recordCollection: ((status: DealCollectionResult["status"]) => Promise<void>) | undefined;
  const drop: DealDrop = (source, stage, reason, identity) => {
    dropped[stage] = (dropped[stage] ?? 0) + 1;
    const counts = sourceCounts[source];
    if (counts) counts.dropped++;
    if (reason === "deal_price_gone" && checking) {
      const bucket = ageBucket(checking.postedAt, ports.now()), ages = goneAge[source] ??= {};
      ages[bucket] = (ages[bucket] ?? 0) + 1;
    }
    const ids: Partial<CoupangIdentity> = Object.fromEntries((["productId", "itemId", "vendorItemId"] as const)
      .flatMap(key => /^\d{1,64}$/u.test(identity?.[key] ?? "") ? [[key, identity![key]]] : []));
    const detail = { source, stage, reason: /^[a-z_]+$/u.test(reason) ? reason : "candidate_failed",
      ...ids, ...(candidateIndex === undefined ? {} : { candidateIndex }) };
    dropDetails.push(detail);
    console.error(JSON.stringify({ event: "deal_candidate_dropped", ...detail }));
  };
  /** Exact counts per source/stage/reason, so an empty run shows where the candidates went. */
  const dropReasons = () => dropDetails.reduce<Record<string, number>>((counts, detail) => {
    const key = `${detail.source}/${detail.stage}/${detail.reason}`;
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
  /** Per source: what was found and kept, why the rest dropped, and how old the kept and the gone candidates were. */
  const sourceSummary = (): DealCollectSourceSummary => Object.fromEntries(Object.entries(sourceCounts).map(([name, counts]) => {
    const source = name as DealProduct["source"];
    const reasons = dropDetails.filter(detail => detail.source === source).reduce<Record<string, number>>((all, detail) => {
      all[detail.reason] = (all[detail.reason] ?? 0) + 1;
      return all;
    }, {});
    return [name, { discovered: counts.discovered, selected: counts.selected, dropReasons: reasons,
      selectedAge: selectedAge[source] ?? {}, goneAge: goneAge[source] ?? {} }];
  }));
  const dropSummary = () => dropDetails.length ? { dropped, dropReasons: dropReasons(), dropDetails } : {};
  try {
    const channelId = parsePartnersChannelId((ports.processEnv ?? process.env)["SNS_DEAL_CHANNEL_ID"]);
    const env = await ports.environment(), binding = resolveBrowserAccount(env);
    if (binding.persona !== "eunji" || env["SNS_DEAL_ENABLED"] !== "true" || !isAbsolute(ports.dataDir))
      return { status: "no_action", reason: "deal_source_unconfigured" } as const;
    store = createNormalPostStore(ports.dataDir, binding.accountId);
    // Minute ticks (buttons, card/deal requests) hold the account lock for about a second at :07/:37 too; waiting
    // briefly like them keeps a whole collection slot from being lost to that overlap.
    if (!(await lockWithin(store, ports.sleep, SHORT_LOCK_WAIT))) return { status: "busy" } as const;
    locked = true;
    const now = ports.now(), path = join(ports.dataDir, `deal-collection-${binding.accountId}.json`);
    const maxPrice = dealMaxPrice(env["SNS_DEAL_MAX_PRICE"]);
    const electronicsMaxPrice = dealElectronicsMaxPrice(env["SNS_DEAL_ELECTRONICS_MAX_PRICE"]);
    const minPrice = dealMinPrice(env["SNS_DEAL_MIN_PRICE"]);
    if (refill) {
      if (activeDealSlot(now) === null) return { status: "no_action", reason: "deal_refill_closed" } as const;
      const snapshot = await store.read(), priceChanged = await dealPriceChangedIds(ports.dataDir);
      const reason = dealGenerationGate(snapshot, now, [], undefined, priceChanged, true);
      if (reason !== null) return { status: "no_action", reason } as const;
      if (freshSlotDealBatch(await readReplacementDealBatch(ports.dataDir, binding.accountId), now, {
        drafts: snapshot.drafts, priceChanged, maxPrice, minPrice, electronicsMaxPrice,
      }))
        return { status: "no_action", reason: "deal_batch_available" } as const;
    }
    let last: { day: string; number: number; attemptedAt: number | null; history: DealCollectionResult[];
      sourceBackoffUntil: SourceBackoffUntil } | null = null;
    try {
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!object(value) || value.accountId !== binding.accountId || typeof value.day !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/u.test(value.day) || !Number.isSafeInteger(value.number) || Number(value.number) < 1 ||
        value.attemptedAt !== null && (!Number.isSafeInteger(value.attemptedAt) || Number(value.attemptedAt) < 0) ||
        value.lowchartAttemptedAt != null && (!Number.isSafeInteger(value.lowchartAttemptedAt) || Number(value.lowchartAttemptedAt) < 0) ||
        value.fallcentAttemptedAt != null && (!Number.isSafeInteger(value.fallcentAttemptedAt) || Number(value.fallcentAttemptedAt) < 0) ||
        value.sourceBackoffUntil !== undefined && (!object(value.sourceBackoffUntil) ||
          Object.entries(value.sourceBackoffUntil).some(([key, until]) =>
            !Object.hasOwn(SCRAPE_DEAL_SOURCES, key) || typeof until !== "number" || !Number.isSafeInteger(until) || until < 0)) ||
        value.history != null && (!Array.isArray(value.history) || value.history.some((item: unknown) => !object(item) ||
          !Number.isSafeInteger(item.at) || (item.status !== "collected" && item.status !== "not_enough_historical_low" &&
            item.status !== "blocked" && item.status !== "no_action") || !object(item.sourceCounts) || !object(item.dropReasons))))
        throw new DealError("invalid_collection_state");
      // Older states also carry the retired Lowchart/Fallcent discovery clocks; they are validated and then dropped.
      last = { day: value.day, number: Number(value.number), attemptedAt: value.attemptedAt === null ? null : Number(value.attemptedAt),
        history: (value.history ?? []).slice(-COLLECTION_HISTORY_LIMIT) as DealCollectionResult[],
        sourceBackoffUntil: value.sourceBackoffUntil ? { ...(value.sourceBackoffUntil as SourceBackoffUntil) } : {} };
    } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    // Owner 2026-11-25 ("진짜특가를수집할수잇는구조로", "폴센트: 발굴에서 빼기", "알구몬같은사이트더발굴하자"): deals are
    // discovered from community hot-deal posts and Coupang Goldbox. Owner 2026-12-10 ("로우차트는 빼버리고"): Coupang's own
    // Partners rows are the only price reference.
    const source = env["SNS_DEAL_SOURCE"] ?? DEFAULT_DEAL_SOURCES;
    const initialArm = source === "owner" ? undefined : dealPriorityArm(now, activeDealSlot(now)?.slot);
    const entries = source.split(",");
    if (source !== "owner" && (new Set(entries).size !== entries.length ||
      entries.some(entry => !(AUTOMATIC_DEAL_SOURCES as readonly string[]).includes(entry))))
      return { status: "no_action", reason: "deal_source_unconfigured" } as const;
    const sources = entries as (AutomaticDealSource | "owner")[];
    const hourlyLimited = !runNow && last?.attemptedAt != null && now - last.attemptedAt < DEAL_COLLECTION_INTERVAL_MS;
    const runDiscovery = source !== "owner" && !hourlyLimited;
    for (const entry of sources) sourceCounts[entry] = { discovered: 0, qualified: 0, selected: 0, dropped: 0,
      ...(entry !== "owner" && hourlyLimited ? { skipped: "collection_hourly_limit" as const } : {}) };
    let history = last?.history ?? [];
    let stateDay = last?.day ?? cardPublicationDay(now);
    let stateNumber = last?.number ?? 1;
    let attemptedAt = last?.attemptedAt ?? null;
    const sourceBackoffUntil: SourceBackoffUntil = { ...(last?.sourceBackoffUntil ?? {}) };
    const saveCollection = () => {
      const pruneAt = ports.now();
      const activeBackoff = Object.fromEntries(
        Object.entries(sourceBackoffUntil).filter(([, until]) => until !== undefined && until > pruneAt));
      return atomicDealJson(path, { accountId: binding.accountId, day: stateDay, number: stateNumber,
        attemptedAt, history, ...(Object.keys(activeBackoff).length > 0 ? { sourceBackoffUntil: activeBackoff } : {}) });
    };
    recordCollection = async status => {
      history = [...history, { at: ports.now(), status, sourceCounts, dropReasons: dropReasons(), sourceSummary: sourceSummary() }]
        .slice(-COLLECTION_HISTORY_LIMIT);
      await saveCollection();
    };
    if (!runDiscovery && source !== "owner") {
      await recordCollection("no_action");
      return { status: "no_action", reason: "collection_hourly_limit", sourceCounts, sourceSummary: sourceSummary() } as const;
    }
    const day = cardPublicationDay(now), number = last?.day === day ? last.number + 1 : 1;
    stateDay = day;
    stateNumber = number;
    let reserved = false;
    const ensureReserved = async () => {
      if (reserved) return;
      attemptedAt = ports.now();
      try { await saveCollection(); }
      catch { throw new DealError("collection_reservation_failed"); }
      reserved = true;
    };
    let ownerLinks: readonly string[] = [];
    if (source === "owner") {
      const file = env["SNS_DEAL_LINK_FILE"] ?? join(ports.dataDir, "deal-links.json");
      const rel = relative(ports.dataDir, file);
      if (!isAbsolute(file) || rel.startsWith("..") || isAbsolute(rel) || (await lstat(file)).isSymbolicLink())
        throw new DealError("invalid_owner_link_file");
      const actual = relative(await realpath(ports.dataDir), await realpath(file));
      if (actual.startsWith("..") || isAbsolute(actual)) throw new DealError("invalid_owner_link_file");
      const entry = await lstat(file);
      if (!entry.isFile() || entry.size > 65_536) throw new DealError("invalid_owner_link_file");
      const links: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!Array.isArray(links) || links.length > 20 || links.some(link => typeof link !== "string" || link.length > 2048))
        throw new DealError("invalid_owner_link_file");
      ownerLinks = links as string[];
      sourceCounts.owner!.discovered = ownerLinks.length;
    }
    if (source === "owner") await saveCollection();
    // Checked before any discovery request, so missing keys never spend a source's reservation.
    const api = ports.partners();
    if (!api) throw new DealError("partners_credentials_missing");
    // Only the API's durable hourly budget bounds searches: it counts sent searches, answers cached ones for free and
    // refuses the rest without a request. A per-run count of cached answers too let the same failing hot posts use up
    // every run before newer ones were ever checked.
    const partners: PartnersDealPorts = { api, fetch: ports.fetch, now: ports.now, drop,
      ...(channelId === undefined ? {} : { channelId }) };
    if (source === "owner") {
      const resolved: string[] = [];
      for (const [index, url] of ownerLinks.entries()) {
        candidateIndex = index;
        const productUrl = await resolveDealUrl(url, ports.fetch);
        const identity = productUrl && coupangIdentity(productUrl);
        if (!productUrl || !identity) drop("owner", "link_resolve", "unresolved_owner_link");
        else if (resolved.includes(productUrl)) drop("owner", "selection", "duplicate_owner_link", identity);
        else if (resolved.length === 10) drop("owner", "selection", "source_limit", identity);
        else resolved.push(productUrl);
      }
      candidateIndex = undefined;
      ownerLinks = resolved;
    }
    const products: DealProduct[] = [];
    const drafts = (await store.read()).drafts;
    const priceChanged = await dealPriceChangedIds(ports.dataDir);
    const activeEligibleDrafts = drafts.filter(draft => !priceChanged.has(draft.id));
    let listingFailure: { error: unknown } | undefined;
    if (runDiscovery) {
      const lists: DiscoveredDeal[][] = [];
      let failures = 0, activeSources = 0;
      for (const entry of sources as AutomaticDealSource[]) {
        if (entry === "goldbox") {
          if (!api.goldbox) {
            if (sources.length === 1) {
              activeSources++;
              drop("goldbox", "discovery", "goldbox_unavailable");
              failures++;
              listingFailure = { error: new DealError("goldbox_unavailable") };
            }
            lists.push([]);
            continue;
          }
          activeSources++;
          try {
            await ensureReserved();
            lists.push([...await discoverGoldbox(api, channelId, ports.now())]);
          } catch (error) {
            if (error instanceof DealError && error.reason === "collection_reservation_failed") throw error;
            if (error instanceof PartnersApiError &&
              (error.reason === "partners_auth_failed" || error.reason === "partners_state_invalid"))
              throw new DealError(error.reason);
            drop("goldbox", "discovery", error instanceof PartnersApiError || error instanceof DealError
              ? error.reason : "source_unavailable");
            lists.push([]);
            failures++;
            listingFailure = { error };
          }
          sourceCounts.goldbox!.discovered = lists.at(-1)!.length;
          continue;
        }
        activeSources++;
        if ((sourceBackoffUntil[entry] ?? 0) > now) {
          drop(entry, "discovery", "source_backoff");
          lists.push([]);
          failures++;
          listingFailure ??= { error: new DealError("source_backoff") };
          sourceCounts[entry]!.discovered = 0;
          continue;
        }
        try {
          await ensureReserved();
          lists.push([...await SCRAPE_DEAL_SOURCES[entry](ports.fetch, now, minPrice)]);
          delete sourceBackoffUntil[entry];
        }
        catch (error) {
          if (error instanceof DealError && error.reason === "collection_reservation_failed") throw error;
          if (error instanceof DealError && (error.httpStatus === 403 || error.httpStatus === 429)) {
            sourceBackoffUntil[entry] = ports.now() + DEAL_SOURCE_FORBIDDEN_BACKOFF_MS;
            // A crash in a later source or Partners lookup must not discard a provider refusal.
            await saveCollection();
          }
          drop(entry, "discovery", error instanceof DealError ? error.reason : "source_unavailable");
          lists.push([]);
          failures++;
          listingFailure = { error };
        }
        sourceCounts[entry]!.discovered = lists.at(-1)!.length;
      }
      // A run that still read one source reports what it found; only a run where every source failed is blocked.
      if (activeSources > 0 && failures < activeSources) listingFailure = undefined;
      // Sources take turns, each in its own hottest-first order; a post another source already offered is read once,
      // preferring exact Coupang product identities over title-only listings to preserve the hourly search budget.
      const merged: DiscoveredDeal[] = [];
      for (let rank = 0; lists.some(list => rank < list.length); rank++) {
        for (const list of lists) {
          const deal = list[rank];
          if (deal === undefined) continue;
          // A stale post must not absorb a live listing or pass along its hot badge.
          if (deal.source !== "goldbox" && dealAgeMs(deal, now) > DEAL_COMMUNITY_MAX_AGE_MS) {
            drop(deal.source, "selection", "stale_deal_post");
            continue;
          }
          const existingIndex = merged.findIndex(seen => sameDeal(seen, deal));
          if (existingIndex === -1) {
            merged.push(deal);
            continue;
          }
          const existing = merged[existingIndex]!;
          const specificity = citationRank(deal) - citationRank(existing);
          const preferNew = specificity > 0 || specificity === 0 && isDirectDealBoard(deal.source) && !isDirectDealBoard(existing.source);
          const [keep, duplicate] = preferNew ? [deal, existing] : [existing, deal];
          drop(duplicate.source, "selection", "duplicate_post");
          merged[existingIndex] = duplicate.hot && keep.source !== "goldbox" ? { ...keep, hot: true } : keep;
        }
      }
      const recentCutoff = now - 7 * 86_400_000;
      const recentProducts = activeEligibleDrafts.filter(draft => Date.parse(draft.createdAt) >= recentCutoff)
        .flatMap(draft => draft.dealCandidate?.products ?? []);
      const recentlyUsedIds = new Set(recentProducts.map(product => product.productId));
      const recentlyUsedNames = recentProducts.map(product => product.name);
      const activeCooldownDrafts = activeEligibleDrafts.filter(
        draft => draft.ownerReview?.rejection === undefined && draft.ownerDeleted === undefined,
      );
      const todayHasElectronics = activeCooldownDrafts.some(draft => cardPublicationDay(Date.parse(draft.createdAt)) === day &&
        (draft.dealCandidate?.products.some(isElectronicsDealProduct) ?? false));
      const recentConflictKeys = new Set(activeCooldownDrafts.filter(draft => Date.parse(draft.createdAt) >= now - DEAL_FAMILY_COOLDOWN_MS)
        .flatMap(draft => draft.dealCandidate?.products.flatMap(dealProductConflictKeys) ?? []));
      // Before search only the post title and a Goldbox row's own category are known.
      const candidateProduct = (deal: DiscoveredDeal) =>
        ({ name: deal.title, ...(deal.categoryName === undefined ? {} : { categoryName: deal.categoryName }) });
      const isElectronicsCandidate = (deal: DiscoveredDeal) => isElectronicsDealProduct(candidateProduct(deal));
      const tier = (deal: DiscoveredDeal): 0 | 1 | 2 | 3 | 4 | 5 => {
        const candidate = candidateProduct(deal);
        if (dealProductConflictKeys(candidate).some(key => recentConflictKeys.has(key))) return 5;
        if (isSlowConversionDeal({ ...candidate, salePrice: deal.price })) return 4;
        if (isSnackDealProduct(candidate) || isPackAmbiguousConsumable(candidate)) return 3;
        const electronics = isElectronicsDealProduct(candidate);
        if (!electronics && (isBulkDealTitle(deal.title) || (deal.price !== null && isPreferredDealPrice(deal.price)))) return 0;
        if (electronics && !todayHasElectronics && deal.price !== null &&
          deal.price >= DEAL_ELECTRONICS_PREFERRED_PRICE.min) return 1;
        return 2;
      };
      const goldboxMerged = merged.filter(deal => deal.source === "goldbox");
      const searchMerged = merged.filter(deal => deal.source !== "goldbox");
      const isAging = (deal: DiscoveredDeal) => {
        const age = dealAgeMs(deal, now);
        return Number.isFinite(age) && age > DEAL_COMMUNITY_AGING_MS;
      };
      const priority = new Map(searchMerged.map(deal => [deal, dealBuyerPriority(candidateProduct(deal))]));
      const tiers: DiscoveredDeal[][] = [[], [], [], [], [], []];
      for (const deal of searchMerged) tiers[tier(deal)]!.push(deal);
      const orderedTier = (index: number) => tiers[index]!.toSorted((a, b) => {
        const fit = priority.get(b)! - priority.get(a)!;
        const preferredElec = index === 1
          ? Number(!(a.price !== null && isPreferredElectronicsPrice(a.price))) -
            Number(!(b.price !== null && isPreferredElectronicsPrice(b.price)))
          : 0;
        const ambiguous = index === 3
          ? Number(isPackAmbiguousConsumable(candidateProduct(a))) - Number(isPackAmbiguousConsumable(candidateProduct(b)))
          : 0;
        const practical = index === 0
          ? Number(isPracticalEssentialDeal(candidateProduct(b))) - Number(isPracticalEssentialDeal(candidateProduct(a)))
          : 0;
        const cited = Number(citationRank(b) > 0) - Number(citationRank(a) > 0);
        return Number(isAging(a)) - Number(isAging(b)) || preferredElec || ambiguous ||
          (initialArm === "focus" && index < 2 ? fit : 0) || cited || Number(b.hot === true) - Number(a.hot === true) ||
          practical || fit;
      });
      const tier0 = orderedTier(0), tier1 = orderedTier(1);
      const interleaved: DiscoveredDeal[] = [];
      for (let i = 0; i < Math.max(tier0.length, tier1.length); i++) {
        if (tier0[i] !== undefined) interleaved.push(tier0[i]!);
        if (tier1[i] !== undefined) interleaved.push(tier1[i]!);
      }
      let catalog: readonly PartnersGoldboxProduct[] | undefined;
      if (searchMerged.length > 0) {
        const apiCatalog = await loadPartnersCatalog(api, channelId);
        const byKey = new Map<string, PartnersGoldboxProduct>();
        for (const row of apiCatalog) {
          byKey.set(`${row.productId}:${row.itemId ?? ""}:${row.vendorItemId ?? ""}`, row);
        }
        // The original Goldbox row still covers a direct post that won the cross-source deduplication.
        for (const deal of lists.find(list => list[0]?.source === "goldbox") ?? []) {
          const id = coupangIdentity(deal.targetUrl);
          if (!id || deal.price === null || !dealImageUrlValid(deal.imageUrl)) continue;
          const key = `${id.productId}:${id.itemId ?? ""}:${id.vendorItemId ?? ""}`;
          if (byKey.has(key)) continue;
          byKey.set(key, {
            productId: id.productId,
            ...(id.itemId === undefined ? {} : { itemId: id.itemId }),
            ...(id.vendorItemId === undefined ? {} : { vendorItemId: id.vendorItemId }),
            name: deal.title, price: deal.price, imageUrl: deal.imageUrl,
            ...(deal.categoryName === undefined ? {} : { categoryName: deal.categoryName }),
            ...(deal.isRocket === undefined ? {} : { isRocket: deal.isRocket }),
            ...(deal.isFreeShipping === undefined ? {} : { isFreeShipping: deal.isFreeShipping }),
          });
        }
        if (byKey.size > 0) catalog = [...byKey.values()];
      }
      const searchPorts: PartnersDealPorts = catalog === undefined ? partners : { ...partners, catalog };
      const ordered = [...interleaved, ...orderedTier(2), ...orderedTier(3), ...tiers[4]!, ...tiers[5]!]
        .toSorted((a, b) => Number(isAging(a)) - Number(isAging(b))).concat(goldboxMerged);
      const deferred = new Map<number, () => Promise<DealProduct | null>>();
      const matches = new Map<number, DealProduct>();
      for (const [index, deal] of ordered.entries()) {
        candidateIndex = index;
        checking = deal;
        // A post without a price cannot be confirmed against Coupang, and one above the cap never posts: neither
        // spends a Partners search.
        if (deal.price === null) { drop(deal.source, "selection", "deal_price_unknown"); continue; }
        const preCap = isElectronicsCandidate(deal) ? Math.max(maxPrice, electronicsMaxPrice) : maxPrice;
        if (deal.price > preCap) { drop(deal.source, "selection", "price_above_cap"); continue; }
        if (deal.price < minPrice) { drop(deal.source, "selection", "price_below_floor"); continue; }
        if (nonEssentialDealProduct(candidateProduct(deal))) { drop(deal.source, "selection", "non_essential_title"); continue; }
        // Goldbox states Coupang's own category: travel tickets, pets, fashion and the like never post.
        if (!dealCategoryAllowed(deal.categoryName)) { drop(deal.source, "selection", "non_essential_category"); continue; }
        const cited = coupangIdentity(deal.targetUrl);
        if (cited && recentlyUsedIds.has(cited.productId) ||
          recentlyUsedNames.some(name => titleSimilarity(deal.title, name) >= SAME_TITLE)) {
          drop(deal.source, "selection", "recently_used", cited ?? undefined);
          continue;
        }
        const product = await partnersDealProduct(deal, { ...searchPorts, deferIdSearch: lookup => deferred.set(index, lookup) });
        if (product) matches.set(index, product);
      }
      for (const [index, lookup] of deferred) {
        candidateIndex = index;
        checking = ordered[index];
        const product = await lookup();
        if (product) matches.set(index, product);
      }
      // Query order never changes selection order or the original index and age recorded for a drop.
      for (const [index, deal] of ordered.entries()) {
        const product = matches.get(index);
        if (!product) continue;
        products.push(product);
        postedAtByProduct.set(product, deal.postedAt);
        // Owner 2026-11-26: every post is checked, within the hourly search budget, so selection ranks all qualified products
        // instead of taking the first three.
        sourceCounts[deal.source]!.qualified++;
      }
      candidateIndex = undefined;
      checking = undefined;
    }
    if (source === "owner") {
      // Only independently resolved, validated owner URLs reach this path; the listed option stays exact.
      products.push(...await ownerLinkListDealSource(ownerLinks, ports.fetch,
        (deal, url) => partnersDealProduct(deal, partners, coupangIdentity(url)!)).candidates());
      sourceCounts.owner!.qualified = products.length;
    }
    const selectedAt = Math.max(now, ports.now());
    const trial = initialArm && initialArm === dealPriorityArm(selectedAt, activeDealSlot(selectedAt)?.slot) &&
      day === cardPublicationDay(selectedAt) ? { priorityArm: initialArm } : {};
    let selected;
    // Selection ranks mass-market essentials first, then 15k-150k electronics when unsaturated, while recent family/brand repeats trail.
    try { selected = selectDealProducts(products, activeEligibleDrafts, selectedAt, drop, { maxPrice, minPrice, electronicsMaxPrice, ...trial }); }
    catch (error) {
      if (error instanceof DealError && error.reason === "not_enough_historical_low" && listingFailure) throw listingFailure.error;
      throw error;
    }
    for (const product of selected) {
      sourceCounts[product.source]!.selected++;
      const bucket = ageBucket(postedAtByProduct.get(product), selectedAt), ages = selectedAge[product.source] ??= {};
      ages[bucket] = (ages[bucket] ?? 0) + 1;
    }
    // Stamp the batch at selection time so `batch.observedAt` is never earlier than the products discovered during this run.
    const batchDay = cardPublicationDay(selectedAt);
    const batchNumber = batchDay === day ? number : last?.day === batchDay ? last.number + 1 : 1;
    stateDay = batchDay;
    stateNumber = batchNumber;
    const batchId = `deal-${batchDay}-${batchNumber}`;
    if (batchDay !== day) await saveCollection();
    await saveDealBatch(ports.dataDir, { version: 1, accountId: binding.accountId, batchId,
      observedAt: new Date(selectedAt).toISOString(), status: "available", products: selected, ...trial });
    await recordCollection("collected");
    return { status: "collected", batchId, products: selected.length, sourceCounts, sourceSummary: sourceSummary(), ...dropSummary() } as const;
  } catch (error) {
    if (error instanceof DealError && error.reason === "not_enough_historical_low") {
      if (recordCollection) await recordCollection("not_enough_historical_low");
      return { status: "no_action", reason: error.reason, sourceCounts, sourceSummary: sourceSummary(), dropped, dropReasons: dropReasons(), dropDetails } as const;
    }
    if (recordCollection && locked) await recordCollection("blocked");
    return { status: "blocked", reason: error instanceof DealError || error instanceof PartnersApiError ? error.reason : "deal_collection_failed",
      ...(Object.keys(sourceCounts).length ? { sourceCounts, sourceSummary: sourceSummary() } : {}),
      ...dropSummary() } as const;
  } finally { if (locked && store) await store.unlock(); }
}
export function dealCollectExitCode(result: Awaited<ReturnType<typeof runDealCollect>>): 0 | 1 | 2 | 75 {
  return result.status === "blocked" ? 1 : result.status === "busy" ? 75 :
    result.status === "no_action" && (result.reason === "collection_hourly_limit" ||
      result.reason === "not_enough_historical_low") ? 2 : 0;
}
if (import.meta.main) {
  const result = await runDealCollect(Bun.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exitCode = dealCollectExitCode(result);
}
