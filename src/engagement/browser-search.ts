/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { BrowserResult, Page } from "./browser";

export interface SearchRows {
  readonly state: "loading" | "ready" | "mismatch" | "error";
  readonly paths: readonly string[];
}

/** Wait for actual result rows, not the earlier navigation shell. */
function watchSearchRows(input: {
  readonly owner: string;
  readonly seen: readonly string[];
  readonly scroll: boolean;
}): Promise<SearchRows> {
  const snapshot = (): SearchRows => {
    const owners = new Set([...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')]
      .flatMap(a => { const name = /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]; return name ? [name.toLowerCase()] : []; }));
    if (owners.size === 1 && !owners.has(input.owner)) return { state: "mismatch", paths: [] };
    const root = document.querySelector('a[href*="filter=recent"]')?.closest('[role="region"]');
    if (!root || !owners.has(input.owner)) return { state: "loading", paths: [] };
    const text = root.textContent ?? "";
    if (/Something went wrong|Couldn't load|오류가 발생|나중에 다시 시도/i.test(text)) return { state: "error", paths: [] };
    const entries = [...root.querySelectorAll<HTMLAnchorElement>('a[href*="/post/"]:has(time)')].flatMap(a => {
      const path = new URL(a.href).pathname, timestamp = Date.parse(a.querySelector("time")?.getAttribute("datetime") ?? "");
      return /^\/@[\w.]+\/post\/[\w-]+$/.test(path) && !path.startsWith(`/@${input.owner}/`) &&
        Number.isFinite(timestamp) && timestamp <= Date.now() && Date.now() - timestamp <= 7 * 86_400_000 ? [{ path, timestamp }] : [];
    }).sort((a, b) => b.timestamp - a.timestamp);
    return { state: "ready", paths: [...new Set(entries.map(entry => entry.path))] };
  };
  const seen = new Set(input.seen);
  return new Promise(resolve => {
    const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(snapshot()); };
    const inspect = () => {
      const current = snapshot();
      if (current.state === "mismatch" || current.state === "error" || current.paths.some(path => !seen.has(path)) ||
        /No results|검색 결과가 없습니다|검색 결과 없음/i.test(document.querySelector('a[href*="filter=recent"]')?.closest('[role="region"]')?.textContent ?? "")) finish();
    };
    const observer = new MutationObserver(inspect);
    const timer = setTimeout(finish, input.scroll ? 3000 : 10000);
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    if (input.scroll) {
      let root = document.querySelector('a[href*="filter=recent"]')?.closest('[role="region"]') ?? null;
      while (root && !(/auto|scroll/.test(getComputedStyle(root).overflowY) && root.scrollHeight > root.clientHeight)) root = root.parentElement;
      (root ?? document.scrollingElement)?.scrollBy(0, window.innerHeight);
    }
    inspect();
  });
}

/** Prefer the observed Recent route; use Top only when it has no eligible rows. */
export async function searchOriginalPaths(page: Page, input: {
  readonly owner: string;
  readonly query: string;
  readonly limit: number;
}): Promise<BrowserResult<readonly string[]>> {
  const base = `https://www.threads.com/search?q=${encodeURIComponent(input.query)}&serp_type=default`;
  const paths = new Set<string>();
  for (const url of [`${base}&filter=recent`, base]) {
    await page.goto(url, { waitUntil: "load" });
    let rows = await page.evaluate(watchSearchRows, { owner: input.owner, seen: [], scroll: false });
    for (let batch = 0; batch < 4; batch++) {
      switch (rows.state) {
        case "mismatch": return { status: "blocked", reason: "identity_mismatch", detail: "search_owner_changed" };
        case "error": case "loading": return { status: "blocked", reason: "missing_data", detail: "search_results_unavailable" };
        case "ready": break;
        default: { const impossible: never = rows.state; throw new TypeError(`Unknown search state: ${typeof impossible}`); }
      }
      const before = paths.size;
      rows.paths.forEach(path => paths.add(path));
      if (paths.size >= input.limit || (batch > 0 && paths.size === before)) break;
      rows = await page.evaluate(watchSearchRows, { owner: input.owner, seen: [...paths], scroll: true });
    }
    if (paths.size) break;
  }
  return { status: "ok", value: [...paths].slice(0, input.limit) };
}
