/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { Sdk } from "./browser";
import { loadOmowrightSdk, openOwnedTab } from "./browser-session";

export type BrowserGrowthReading =
  | { readonly status: "available"; readonly followers: number }
  | { readonly status: "unavailable"; readonly reason: "identity_mismatch" | "missing_counter" | "invalid_counter" |
      "loading" | "page_error" | "navigation_error" | "inspection_error" | "browser_error" };
export type BrowserGrowthOptions = {
  readonly cdpUrl: string;
  readonly loaderPath: string;
  readonly expectedUsername: string;
};
export interface BrowserGrowthCollector {
  collect(): Promise<BrowserGrowthReading>;
  close(): Promise<void>;
}
export const BROWSER_GROWTH_READY_TIMEOUT_MS = 10_000;
export const BROWSER_GROWTH_POLL_INTERVAL_MS = 250;
export type BrowserGrowthTiming = {
  readonly readyTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
};
type GrowthSdk = Pick<Sdk, "connect" | "createAgentTabs">;

/** Serialized into the page; only the verified profile payload or header is a numeric source. */
function inspectBrowserGrowth(expectedUsername: string): BrowserGrowthReading {
  const visible = (element: Element): element is HTMLElement =>
    element instanceof HTMLElement && element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== "hidden";
  if (location.origin !== "https://www.threads.com" ||
    location.pathname.replace(/\/$/, "").toLowerCase() !== `/@${expectedUsername}`) {
    return { status: "unavailable", reason: "identity_mismatch" };
  }
  const main = document.querySelector('main,[role="main"]') ?? document.body;
  const profiles = [...document.querySelectorAll('a:has(svg:is([title="Profile"],[title="프로필"],[aria-label="Profile"],[aria-label="프로필"]))')].filter(visible);
  if (profiles.length === 0) {
    if (main && [...main.querySelectorAll('[role="alert"]')].some(visible)) return { status: "unavailable", reason: "page_error" };
    return { status: "unavailable", reason: "loading" };
  }
  const owners = new Set(profiles.map(element => /^\/@([\w.]+)\/?$/.exec(element.getAttribute("href") ?? "")?.[1]?.toLowerCase()));
  if (owners.size !== 1 || !owners.has(expectedUsername)) {
    return { status: "unavailable", reason: "identity_mismatch" };
  }
  if ([...main.querySelectorAll('[role="alert"]')].some(visible)) return { status: "unavailable", reason: "page_error" };

  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  const items = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
  const validCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const exactCounts = new Set<number>();
  for (const script of document.querySelectorAll('script[type="application/json"][data-sjs]')) {
    const text = script.textContent ?? "";
    if (!text.includes("BarcelonaProfilePageDirectQueryRelayPreloader")) continue;
    let payload: unknown;
    try { payload = JSON.parse(text); } catch (error) { if (error instanceof SyntaxError) continue; throw error; }
    // Inspect only the direct profile query's result.data.user, not post/recommendation users.
    for (const outer of items(field(payload, "require")).map(items)) {
      if (outer[0] !== "ScheduledServerJS" || outer[1] !== "handle") continue;
      for (const block of items(outer[3])) {
        for (const relay of items(field(field(block, "__bbox"), "require")).map(items)) {
          if (relay[0] !== "RelayPrefetchedStreamCache" || relay[1] !== "next") continue;
          const [cache, envelope] = items(relay[3]);
          if (typeof cache !== "string" || !cache.startsWith("adp_BarcelonaProfilePageDirectQueryRelayPreloader_")) continue;
          const result = field(field(envelope, "__bbox"), "result");
          const user = field(field(result, "data"), "user");
          if (user == null) continue;
          const username = field(user, "username");
          if (typeof username !== "string" || username.toLowerCase() !== expectedUsername) {
            return { status: "unavailable", reason: "identity_mismatch" };
          }
          const count = field(user, "follower_count");
          if (count == null) continue;
          if (!validCount(count)) return { status: "unavailable", reason: "invalid_counter" };
          exactCounts.add(count);
        }
      }
    }
  }
  if (exactCounts.size > 1) return { status: "unavailable", reason: "invalid_counter" };
  const [exactCount] = exactCounts;
  if (exactCount !== undefined) return { status: "available", followers: exactCount };

  if ([...main.querySelectorAll('[aria-busy="true"],[role="progressbar"]')].some(visible)) {
    return { status: "unavailable", reason: "loading" };
  }
  const headings = [...main.querySelectorAll("h1")].filter(visible);
  if (headings.length === 0) {
    return { status: "unavailable", reason: "loading" };
  }
  const counterText = (element: HTMLElement) => element.innerText.trim().replace(/\s+/g, " ");
  const counterShape = (text: string) => text.length <= 80 && /^(?:.+ followers?|followers? .+|팔로워 .+)$/i.test(text);
  const hasPost = (element: Element) => element.querySelector('article,time,a[href*="/post/"]') !== null;
  const counters = new Set<HTMLElement>();
  for (const heading of headings) {
    for (let root = heading.parentElement; root && root !== document.body; root = root.parentElement) {
      if (hasPost(root)) break;
      const elements = [...root.querySelectorAll("*")].filter(visible);
      const controls = root.nextElementSibling;
      const adjacent = controls && !hasPost(controls) ? [...controls.querySelectorAll("*")].filter(visible) : [];
      const username = elements.some(element => element.innerText.trim().replace(/^@/, "").toLowerCase() === expectedUsername);
      const edit = [...elements, ...adjacent].some(element => /^(Edit profile|프로필 편집)$/i.test(element.innerText.trim()));
      if (!username || !edit) continue;
      for (const element of root.querySelectorAll("a,button,div,span")) {
        if (visible(element) && counterShape(counterText(element)) &&
          ![...element.children].some(child => visible(child) && counterShape(counterText(child)))) counters.add(element);
      }
      break;
    }
  }
  if (counters.size !== 1) return { status: "unavailable", reason: "missing_counter" };
  const text = [...counters][0]?.innerText.trim().replace(/\s+/g, " ") ?? "";
  const label = /^(?:(.+) followers?|followers? (.+)|팔로워 (.+?)(?:\s*명)?)$/i.exec(text);
  const amount = label?.[1] ?? label?.[2] ?? label?.[3] ?? "";
  const number = /^(\d+|[1-9]\d{0,2}(?:,\d{3})+)(?:\.(\d+))?\s*([천만])?$/.exec(amount);
  const [whole, fraction = "", unit] = number?.slice(1) ?? [];
  const places = unit === "만" ? 4 : unit === "천" ? 3 : 0;
  const followers = whole !== undefined && fraction.length <= places
    ? Number(whole.replaceAll(",", "") + fraction.padEnd(places, "0")) : NaN;
  if (!validCount(followers)) return { status: "unavailable", reason: "invalid_counter" };
  return { status: "available", followers };
}

/** A read-only owned tab; no Graph endpoint, public action, or shared-profile mutation. */
export async function createBrowserGrowthCollector(
  options: BrowserGrowthOptions,
  runtime?: GrowthSdk,
  timing?: BrowserGrowthTiming,
): Promise<BrowserGrowthCollector> {
  const owner = options.expectedUsername.toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(owner)) throw new TypeError("Invalid expected owner");
  const sdk = runtime ?? await loadOmowrightSdk<GrowthSdk>(options.loaderPath);
  const tab = await openOwnedTab(sdk, options.cdpUrl);
  const readyTimeoutMs = Math.max(0, timing?.readyTimeoutMs ?? BROWSER_GROWTH_READY_TIMEOUT_MS);
  const pollIntervalMs = Math.max(1, timing?.pollIntervalMs ?? BROWSER_GROWTH_POLL_INTERVAL_MS);
  const now = timing?.now ?? Date.now;
  const sleep = timing?.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let closed = false, busy = false;
  return {
    async collect() {
      if (closed || busy) return { status: "unavailable", reason: "browser_error" };
      busy = true;
      let reason: "navigation_error" | "inspection_error" = "navigation_error";
      try {
        await tab.page.goto(`https://www.threads.com/@${owner}`, { waitUntil: "load" });
        reason = "inspection_error";
        const deadline = now() + readyTimeoutMs;
        for (;;) {
          const reading = await tab.page.evaluate(inspectBrowserGrowth, owner);
          if (reading.status !== "unavailable" || reading.reason !== "loading") return reading;
          const remaining = deadline - now();
          if (remaining <= 0) return reading;
          await sleep(Math.min(pollIntervalMs, remaining));
        }
      } catch {
        return { status: "unavailable", reason };
      } finally { busy = false; }
    },
    async close() {
      if (closed) return;
      if (busy) throw new TypeError("Cannot close an active collector");
      closed = true;
      await tab.close();
    },
  };
}
