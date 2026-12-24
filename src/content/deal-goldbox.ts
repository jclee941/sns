import { PartnersApiError } from "../integrations/coupang-partners-api";
import type { CoupangPartnersApi, PartnersGoldboxProduct } from "../integrations/coupang-partners-api";
import type { DiscoveredDeal } from "./deal-algumon";
import { canonicalCoupangUrl } from "./deal-source";

/** Official Coupang Partners category IDs matched to high-conversion deal topics:
 *  생활용품(1014), 주방용품(1013), 식품(1012), 홈인테리어(1015), 가전디지털(1016). */
export const DEAL_BEST_CATEGORY_IDS = ["1014", "1013", "1012", "1015", "1016"] as const;

/** Official Coupang Partners Goldbox curated deals; preserves exact product/item identity without spending search budget. */
export async function discoverGoldbox(api: CoupangPartnersApi, channelId: string | undefined, now: number): Promise<readonly DiscoveredDeal[]> {
  if (!api.goldbox) return [];
  const rows = await api.goldbox(channelId);
  const observedAt = new Date(now).toISOString();
  return rows.map((row): DiscoveredDeal => {
    return {
      title: row.name,
      shop: "쿠팡",
      price: row.price,
      imageUrl: row.imageUrl,
      targetUrl: canonicalCoupangUrl(row),
      postedAt: observedAt,
      tags: [],
      community: "골드박스",
      source: "goldbox",
      ...(row.categoryName === undefined ? {} : { categoryName: row.categoryName }),
      ...(row.isRocket === undefined ? {} : { isRocket: row.isRocket }),
      ...(row.isFreeShipping === undefined ? {} : { isFreeShipping: row.isFreeShipping }),
    };
  });
}

const catalogKey = (row: Pick<PartnersGoldboxProduct, "productId" | "itemId" | "vendorItemId">) =>
  `${row.productId}:${row.itemId ?? ""}:${row.vendorItemId ?? ""}`;

/** Pulls zero-search-budget official catalogs (`bestCategories` + `coupangPL`) so community hot deals can reverse-match
 *  against local Coupang rows before touching the 10-search/hour `api.search` budget. */
export async function loadPartnersCatalog(api: CoupangPartnersApi, channelId: string | undefined): Promise<readonly PartnersGoldboxProduct[]> {
  const byKey = new Map<string, PartnersGoldboxProduct>();
  const ingest = (rows: readonly PartnersGoldboxProduct[]) => {
    for (const row of rows) {
      const key = catalogKey(row);
      if (!byKey.has(key)) byKey.set(key, row);
    }
  };
  const calls: (() => Promise<readonly PartnersGoldboxProduct[]>)[] = [
    ...DEAL_BEST_CATEGORY_IDS.flatMap(id => api.bestCategories ? [() => api.bestCategories!(id, channelId)] : []),
    ...(api.coupangPL ? [() => api.coupangPL!(channelId)] : []),
  ];
  for (const call of calls) {
    try {
      ingest(await call());
    } catch (error) {
      if (error instanceof PartnersApiError) {
        if (error.reason === "partners_auth_failed" || error.reason === "partners_state_invalid") throw error;
        if (error.reason === "partners_rate_limited") break;
        continue;
      }
      throw error;
    }
  }
  return [...byKey.values()];
}
