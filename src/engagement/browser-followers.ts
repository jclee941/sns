/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { BrowserBlocked, BrowserResult, Page } from "./browser";
import { observeMutation } from "./browser-network";
import type { NetworkSdk } from "./browser-network";
import { isRecord as record } from "../config/record";

// Post-independent follow-back: the owner's own follower list (never suggestions) and the follower's profile Follow control.
const ID = /^[1-9]\d{0,63}$/;
const USERNAME = /^[a-z0-9._]{1,30}$/;
/** Full follower inventory stays bounded even when the provider never terminates pagination. */
export const MAX_FOLLOWER_PAGES = 1_000;
const FAILURES = ["module_unavailable", "query_contract", "navigation", "auth_required", "identity_mismatch", "owner_mismatch",
  "graphql_errors", "request_failed", "timeout", "empty_response", "malformed_response", "pagination"] as const;
const blocked = (reason: BrowserBlocked["reason"], detail: string): BrowserBlocked => ({ status: "blocked", reason, detail });

/** `null` relation means the provider returned missing or non-boolean data for this person: never a follow candidate. */
export type FollowerRelation = { readonly followedBy: boolean; readonly following: boolean; readonly outgoingRequest: boolean };
/** Fresh native preflight observation, persisted only with a new bundle reservation. */
export type FollowOrigin = FollowerRelation & { readonly observedAt: number };
export type FollowerMember = { readonly id: string; readonly username: string; readonly relation: FollowerRelation | null };
export type FollowerScan = {
  /** Numeric web viewer ID the list was bound to (the query's returned user must equal the verified viewer). */
  readonly ownerId: string;
  readonly ownerUsername: string;
  readonly members: readonly FollowerMember[];
  readonly pages: number;
  /** False when the page budget ended before `has_next_page` became false. */
  readonly complete: boolean;
  /** Rows dropped for invalid ID/username, conflicting duplicates or a conflicting username/ID pair. */
  readonly malformed: number;
};
export type FollowBackTarget = { readonly id: string; readonly username: string };
export type ProfileFollowState = "ready" | "already" | "requested";
/** `requested` is only an accepted/sent follow request, never a confirmed mutual follow. */
export type FollowBackResult = { readonly status: "done" | "already" | "requested" | "uncertain" } | BrowserBlocked;
export interface FollowBackPort {
  /** The owner's follower list, `maxPages` Relay pages at most; read-only. */
  /** `caughtUp` may end paging early after a page (the scan is then incomplete); readers may ignore it. */
  followers(maxPages: number, caughtUp?: (page: readonly FollowerMember[]) => boolean): Promise<BrowserResult<FollowerScan>>;
  /** Read-only: the verified profile's own Follow control state. */
  planFollowBack(target: FollowBackTarget): Promise<BrowserResult<ProfileFollowState>>;
  /** One guarded native press; never retried. `uncertain` is retained for the adapter's lifetime. */
  followBack(target: FollowBackTarget): Promise<FollowBackResult>;
}

type CollectInput = {
  readonly origin: string; readonly username: string; readonly browserId: string | null;
  readonly maxPages: number; readonly first: number; readonly timeoutMs: number;
};

/**
 * Serialized into the owned profile page; self-contained. Verifies the viewer BEFORE the one fixed read-only query
 * (BarcelonaFriendshipsFollowersTabQuery) is executed with the verified viewer's own ID, and that the returned
 * `data.user.id` equals it. Returns primitives only; never module, request or credential data.
 */
async function collectFollowers(input: CollectInput): Promise<unknown> {
  const fail = (reason: string) => ({ status: "failed", reason });
  const field = (value: unknown, key: string): unknown =>
    (typeof value === "object" && value !== null) || typeof value === "function" ? Reflect.get(value, key) : undefined;
  const call = (target: unknown, key: string, args: readonly unknown[]): unknown => {
    const fn = field(target, key);
    if (typeof fn !== "function") throw new TypeError("module_contract");
    return Reflect.apply(fn, target, [...args]);
  };
  const onProfile = () => location.origin === input.origin && location.pathname.replace(/\/$/, "").toLowerCase() === `/@${input.username}`;
  const load = (name: string): unknown => {
    const loader: unknown = onProfile() ? Reflect.get(window, "require") : undefined;
    if (typeof loader !== "function") return undefined;
    try { return Reflect.apply(loader, window, [name]); } catch { return undefined; }
  };
  const viewer = () => {
    const shared = load("BarcelonaSharedData"), owner = field(shared, "viewer");
    const id = field(owner, "id"), username = field(owner, "username");
    return { loaded: shared !== undefined && shared !== null, present: owner !== undefined && owner !== null,
      id: typeof id === "string" && /^[1-9]\d{0,63}$/.test(id) ? id : null, username: typeof username === "string" ? username : null };
  };
  const modules = () => ({ runtime: load("RelayRuntime"), environment: load("BarcelonaRelayEnvironment"),
    query: load("BarcelonaFriendshipsFollowersTabQuery.graphql") });
  const ready = () => {
    const owner = viewer(), found = modules();
    return owner.id !== null && owner.username !== null && Boolean(found.runtime) && Boolean(found.environment) && Boolean(found.query);
  };
  await new Promise<void>(resolve => {
    const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
    const observer = new MutationObserver(() => { if (!onProfile() || ready()) finish(); });
    const timer = setTimeout(finish, input.timeoutMs);
    if (!onProfile() || ready()) { finish(); return; }
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  if (!onProfile()) return fail(/^\/(?:accounts\/)?login/.test(location.pathname) ? "auth_required" : "navigation");
  const owner = viewer();
  if (!owner.loaded) return fail("module_unavailable");
  if (!owner.present) return fail("auth_required");
  if (owner.id === null || owner.username === null) return fail("malformed_response");
  if (owner.username.toLowerCase() !== input.username || (input.browserId !== null && owner.id !== input.browserId)) return fail("identity_mismatch");
  const ownerId = owner.id;
  const { runtime, environment, query } = modules();
  if (!runtime || !environment || !query) return fail("module_unavailable");
  const params = field(query, "params");
  if (field(params, "name") !== "BarcelonaFriendshipsFollowersTabQuery" || field(params, "operationKind") !== "query") return fail("query_contract");

  const execute = (variables: Record<string, unknown>) => new Promise<{ readonly ok: true; readonly payload: unknown } | { readonly ok: false; readonly reason: string }>(resolve => {
    let settled = false, subscription: unknown = null;
    const unsubscribe = () => { if (subscription !== null) { try { call(subscription, "unsubscribe", []); } catch { /* already closed */ } } };
    const done = (value: { readonly ok: true; readonly payload: unknown } | { readonly ok: false; readonly reason: string }) => {
      if (settled) return;
      settled = true; clearTimeout(timer); unsubscribe(); resolve(value);
    };
    const timer = setTimeout(() => done({ ok: false, reason: "timeout" }), input.timeoutMs);
    try {
      const request = call(runtime, "getRequest", [query]);
      const operation = call(runtime, "createOperationDescriptor", [request, variables, { force: true }]);
      const observable = call(environment, "execute", [{ operation }]);
      const returned = call(observable, "subscribe", [{
        start: (started: unknown) => { subscription = started; },
        next: (payload: unknown) => done({ ok: true, payload }),
        error: () => done({ ok: false, reason: "request_failed" }),
        complete: () => done({ ok: false, reason: "empty_response" }),
      }]);
      if (subscription === null) subscription = returned;
      if (settled) unsubscribe();
    } catch { done({ ok: false, reason: "query_contract" }); }
  });

  type Row = { id: string; username: string; relation: { followedBy: boolean; following: boolean; outgoingRequest: boolean } | null };
  const rows = new Map<string, Row>(), conflicts = new Set<string>(), cursors = new Set<string>();
  let malformed = 0, pages = 0, complete = false, after: string | null = null;
  while (pages < input.maxPages) {
    const read = await execute({ first: input.first, after, userID: ownerId });
    if (!read.ok) return fail(read.reason);
    pages += 1;
    const errors = field(read.payload, "errors");
    if (errors !== undefined && errors !== null && !(Array.isArray(errors) && errors.length === 0)) return fail("graphql_errors");
    const user = field(field(read.payload, "data"), "user");
    if (user === undefined || user === null) return fail("empty_response");
    const returnedId = field(user, "id");
    if (typeof returnedId !== "string") return fail("malformed_response");
    if (returnedId !== ownerId) return fail("owner_mismatch");
    const followers = field(user, "followers"), edges = field(followers, "edges"), info = field(followers, "page_info");
    if (!Array.isArray(edges) || typeof info !== "object" || info === null) return fail("malformed_response");
    for (const edge of edges) {
      const node = field(edge, "node"), pk = field(node, "pk"), name = field(node, "username"), status = field(node, "friendship_status");
      if (typeof pk !== "string" || !/^[1-9]\d{0,63}$/.test(pk) || typeof name !== "string" || !/^[A-Za-z0-9._]{1,30}$/.test(name)) { malformed += 1; continue; }
      const by = field(status, "followed_by"), following = field(status, "following"), requested = field(status, "outgoing_request");
      const relation = typeof by === "boolean" && typeof following === "boolean" && typeof requested === "boolean"
        ? { followedBy: by, following, outgoingRequest: requested } : null;
      const row: Row = { id: pk, username: name.toLowerCase(), relation };
      const earlier = rows.get(pk);
      if (earlier !== undefined && JSON.stringify(earlier) !== JSON.stringify(row)) conflicts.add(pk);
      rows.set(pk, row);
    }
    const more = field(info, "has_next_page"), end = field(info, "end_cursor");
    if (more === false) { complete = true; break; }
    if (more !== true || typeof end !== "string" || end === "" || cursors.has(end)) return fail("pagination");
    cursors.add(end);
    after = end;
  }
  const names = new Map<string, number>();
  for (const row of rows.values()) names.set(row.username, (names.get(row.username) ?? 0) + 1);
  const members = [...rows.values()].filter(row => !conflicts.has(row.id) && names.get(row.username) === 1);
  malformed += rows.size - members.length;
  return { status: "ok", ownerId, ownerUsername: owner.username.toLowerCase(), members, pages, complete, malformed };
}

/**
 * Serialized into the owned own-profile page. The app loads its follower query module only with the profile's own Followers
 * list, so this opens that read-only dialog through the header control whose whole text is the follower count.
 */
function openFollowersDialog(input: { readonly origin: string; readonly username: string }):
  "opened" | "navigation" | "auth_required" | "control_unavailable" {
  if (location.origin !== input.origin || location.pathname.replace(/\/$/, "").toLowerCase() !== `/@${input.username}`) {
    return /^\/(?:accounts\/)?login/.test(location.pathname) ? "auth_required" : "navigation";
  }
  const control = [...document.querySelectorAll('div[role="button"]')].find(element => {
    const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
    return /^[\d.,]+\s*[KkMm천만]?\s*followers?$/i.test(text) || /^팔로워\s*[\d.,]+\s*[천만]?\s*명?$/.test(text);
  });
  if (!(control instanceof HTMLElement)) return "control_unavailable";
  control.click();
  return "opened";
}

/** Strict re-validation of the page result. The page may be compromised by target data; nothing is trusted by shape alone. */
function parseFollowerScan(raw: unknown, expected: { readonly username: string; readonly browserId: string | null }): BrowserResult<FollowerScan> {
  if (!record(raw)) return blocked("missing_data", "followers_malformed_response");
  if (raw["status"] === "failed") {
    const reason = FAILURES.find(item => item === raw["reason"]) ?? "malformed_response";
    return reason === "identity_mismatch" || reason === "owner_mismatch" ? blocked("identity_mismatch", `followers_${reason}`) :
      blocked("missing_data", `followers_${reason}`);
  }
  const { ownerId, ownerUsername, members, pages, complete, malformed } = raw;
  if (raw["status"] !== "ok" || typeof ownerId !== "string" || !ID.test(ownerId) || typeof ownerUsername !== "string" ||
    !Array.isArray(members) || typeof pages !== "number" || !Number.isSafeInteger(pages) || pages < 1 ||
    typeof complete !== "boolean" || typeof malformed !== "number" || !Number.isSafeInteger(malformed) || malformed < 0) {
    return blocked("missing_data", "followers_malformed_response");
  }
  if (ownerUsername !== expected.username || (expected.browserId !== null && ownerId !== expected.browserId)) {
    return blocked("identity_mismatch", "followers_owner");
  }
  const parsed: FollowerMember[] = [], ids = new Set<string>(), names = new Set<string>();
  let dropped = malformed;
  for (const item of members) {
    const relation = record(item) ? item["relation"] : undefined;
    const valid = record(item) && typeof item["id"] === "string" && ID.test(item["id"]) &&
      typeof item["username"] === "string" && USERNAME.test(item["username"]);
    if (!valid) { dropped += 1; continue; }
    const id = String(item["id"]), username = String(item["username"]);
    // The owner never follows itself back; a repeated ID or handle is a conflict, not a second person.
    if (id === ownerId || username === expected.username) continue;
    if (ids.has(id) || names.has(username)) return blocked("missing_data", "followers_conflict");
    ids.add(id); names.add(username);
    if (relation === null) { parsed.push({ id, username, relation: null }); continue; }
    const by = record(relation) ? relation["followedBy"] : undefined, following = record(relation) ? relation["following"] : undefined;
    const requested = record(relation) ? relation["outgoingRequest"] : undefined;
    parsed.push({ id, username, relation: typeof by === "boolean" && typeof following === "boolean" && typeof requested === "boolean"
      ? { followedBy: by, following, outgoingRequest: requested } : null });
  }
  return { status: "ok", value: { ownerId, ownerUsername, members: parsed, pages, complete, malformed: dropped } };
}

type ProfileButtonState = "ready" | "following" | "requested";
export type ProfileReading = {
  readonly owner: string | null;
  readonly path: string;
  readonly state: ProfileButtonState | "missing" | "ambiguous";
  /** Numeric IDs of embedded objects naming this username; the profile is bound to the follower only when exactly one equals it. */
  readonly ids: readonly string[];
  readonly followedBy: readonly boolean[];
  readonly point: { readonly x: number; readonly y: number } | null;
};

/**
 * Serialized into the owned profile page. The Follow control counts only inside the smallest profile-header scope that
 * names this user, contains a Message/Mention button, and links to no other profile; suggestion cards never qualify.
 * That Message/Mention button must share the control's action row (within two ancestor levels), so the person's own post
 * avatar Follow icons, which meet the header only far above, never qualify.
 * With `arm`, it waits for a stable actual hit target and installs a trusted-event guard that cancels any press whose
 * target is not that exact control.
 */
export function inspectProfileFollow(input: { readonly owner: string; readonly username: string; readonly arm: boolean }): Promise<ProfileReading> {
  const username = input.username, wanted = `/@${username}`;
  const labelOf = (el: Element) => (el.getAttribute("aria-label") ?? el.textContent ?? "").trim();
  const handle = (href: string) => /^\/@([\w.]+)/.exec(href)?.[1]?.toLowerCase();
  const visible = (el: Element): el is HTMLElement => el instanceof HTMLElement && el.getClientRects().length > 0;
  const stateOf = (label: string): ProfileButtonState | null =>
    /^(Follow|Follow back|팔로우)$/.test(label) ? "ready" : /^(Following|팔로잉)$/.test(label) ? "following" :
      /^(Requested|요청됨)$/.test(label) ? "requested" : null;
  const identity = () => {
    const owners = [...new Set([...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')]
      .map(a => /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase()))];
    return { owner: owners.length === 1 ? owners[0] ?? null : null, path: location.pathname.replace(/\/$/, "").toLowerCase() };
  };
  const identityOk = () => {
    const current = identity();
    return current.owner === input.owner && current.path === wanted;
  };
  const accepted = (): { readonly element: HTMLElement; readonly state: ProfileButtonState }[] => {
    const all = [...document.querySelectorAll('button,[role="button"]')].filter(visible).flatMap(element => {
      const state = stateOf(labelOf(element));
      return state === null ? [] : [{ element, state }];
    });
    const innermost = all.filter(item => !all.some(other => other !== item && item.element.contains(other.element)));
    return innermost.filter(({ element }) => {
      let actionRow = false;
      for (let root = element.parentElement, depth = 0; root && root !== document.body; root = root.parentElement, depth += 1) {
        if ([...root.querySelectorAll('a[href^="/@"]')].some(a => handle(a.getAttribute("href") ?? "") !== username)) return false;
        const message = [...root.querySelectorAll('button,[role="button"]')].some(b => visible(b) && /^(Message|Mention|메시지|언급)$/.test(labelOf(b)));
        if (message && depth <= 2) actionRow = true;
        if (message && (root.textContent ?? "").toLowerCase().includes(username)) return actionRow;
      }
      return false;
    });
  };
  const embedded = () => {
    const ids = new Set<string>(), followedBy: boolean[] = [];
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (typeof value !== "object" || value === null) return;
      const item: Record<string, unknown> = Object.fromEntries(Object.entries(value));
      const name = item["username"], relation = item["friendship_status"];
      if (typeof name === "string" && name.toLowerCase() === username) {
        for (const key of ["pk", "id"]) { const id = item[key]; if (typeof id === "string" && /^[1-9]\d{0,63}$/.test(id)) ids.add(id); }
        if (typeof relation === "object" && relation !== null && "followed_by" in relation && typeof relation.followed_by === "boolean") followedBy.push(relation.followed_by);
      }
      Object.values(item).filter(v => typeof v === "object" && v !== null).forEach(visit);
    };
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      if (!script.textContent?.toLowerCase().includes(username)) continue;
      try { visit(JSON.parse(script.textContent)); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    return { ids: [...ids], followedBy };
  };
  const summary = (point: { readonly x: number; readonly y: number } | null): ProfileReading => {
    const found = accepted();
    return { ...identity(), state: found.length === 0 ? "missing" : found.length === 1 ? found[0]?.state ?? "missing" : "ambiguous", ...embedded(), point };
  };
  if (!identityOk()) return Promise.resolve(summary(null));
  const install = () => {
    let cancelled = false, clicked = false;
    const events = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"];
    const cleanup = () => { for (const type of events) window.removeEventListener(type, guard, true); };
    const guard = (event: Event) => {
      if (!event.isTrusted) return;
      const found = accepted(), only = found.length === 1 ? found[0] : undefined;
      if (!cancelled && identityOk() && only && only.state === "ready" && event.target instanceof Node && only.element.contains(event.target)) {
        if (event.type === "click") clicked = true;
      } else {
        cancelled = true;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      if (event.type === "click") cleanup();
    };
    for (const type of events) window.addEventListener(type, guard, { capture: true, passive: false });
    Reflect.set(window, "__snsProfileFollowInput", { finish: () => { cleanup(); return !cancelled && clicked; } });
  };
  return new Promise(resolve => {
    let frame = 0, scrolled: HTMLElement | null = null, previous: { readonly element: HTMLElement; readonly box: string } | null = null;
    const finish = (point: { readonly x: number; readonly y: number } | null) => {
      cancelAnimationFrame(frame); clearTimeout(timer);
      if (point) install();
      resolve(summary(point));
    };
    const tick = () => {
      if (!identityOk()) { finish(null); return; }
      const found = accepted(), only = found.length === 1 ? found[0] : undefined;
      if (only && (!input.arm || only.state !== "ready")) { finish(null); return; }
      if (only) {
        const box = only.element.getBoundingClientRect();
        if (scrolled !== only.element && (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth)) {
          scrolled = only.element;
          only.element.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" });
          previous = null;
        } else {
          const x = box.left + box.width / 2, y = box.top + box.height / 2;
          const hit = box.width > 0 && box.height > 0 && x >= 0 && y >= 0 && x < innerWidth && y < innerHeight ? document.elementFromPoint(x, y) : null;
          const key = `${box.left}:${box.top}:${box.width}:${box.height}`;
          if (hit && only.element.contains(hit)) {
            if (previous?.element === only.element && previous.box === key) { finish({ x, y }); return; }
            previous = { element: only.element, box: key };
          } else previous = null;
        }
      } else previous = null;
      frame = requestAnimationFrame(tick);
    };
    const timer = setTimeout(() => finish(null), input.arm ? 10_000 : 8_000);
    frame = requestAnimationFrame(tick);
  });
}

/** Reports whether the guarded press hit exactly the control; clears the window state either way. */
export function completeProfileFollowInput(): boolean {
  const state: unknown = Reflect.get(window, "__snsProfileFollowInput");
  Reflect.deleteProperty(window, "__snsProfileFollowInput");
  return typeof state === "object" && state !== null && "finish" in state && typeof state.finish === "function" && state.finish() === true;
}

function parseReading(raw: unknown): ProfileReading | null {
  if (!record(raw)) return null;
  const { owner, path, state, ids, followedBy, point } = raw;
  const states = ["ready", "following", "requested", "missing", "ambiguous"];
  if ((owner !== null && typeof owner !== "string") || typeof path !== "string" || typeof state !== "string" || !states.includes(state) ||
    !Array.isArray(ids) || !ids.every(id => typeof id === "string" && ID.test(id)) ||
    !Array.isArray(followedBy) || !followedBy.every(value => typeof value === "boolean")) return null;
  const at = record(point) && typeof point["x"] === "number" && typeof point["y"] === "number" ? { x: point["x"], y: point["y"] } : null;
  const status: ProfileReading["state"] = state === "ready" || state === "following" || state === "requested" || state === "ambiguous" ? state : "missing";
  return { owner: owner === null ? null : String(owner), path, state: status, ids: ids.map(String), followedBy: followedBy.map(Boolean), point: at };
}

async function pointerClick(page: Page, at: { readonly x: number; readonly y: number }): Promise<boolean> {
  const sessionId = await page.resolveSessionId();
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y, button: "none", buttons: 0 }, sessionId);
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", buttons: 1, clickCount: 1 }, sessionId);
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", buttons: 0, clickCount: 1 }, sessionId);
  return page.evaluate(completeProfileFollowInput, null);
}

export interface FollowBackContext {
  readonly page: Page;
  readonly sdk: NetworkSdk;
  readonly expected: string;
  /** Configured numeric web viewer for browser-namespace accounts; app-namespace accounts have none to compare. */
  readonly expectedBrowserId: string | null;
  readonly origin: string;
  readonly navigate: (url: string, selector?: string) => Promise<void>;
  readonly run: <T>(work: () => Promise<BrowserResult<T>>) => Promise<BrowserResult<T>>;
  readonly uncertain: Set<string>;
}

export function createFollowBackPort(context: FollowBackContext): FollowBackPort {
  const { page, expected } = context;
  const valid = (target: FollowBackTarget) => ID.test(target.id) && USERNAME.test(target.username) && target.username !== expected;
  /** Navigates to the follower's profile and binds it to the exact verified person before any control is trusted. */
  async function profile(target: FollowBackTarget, arm: boolean): Promise<BrowserResult<ProfileReading>> {
    await context.navigate(`${context.origin}/@${target.username}`);
    const reading = parseReading(await page.evaluate(inspectProfileFollow, { owner: expected, username: target.username, arm }));
    if (reading === null) return blocked("missing_data", "profile_malformed");
    if (reading.owner !== expected) return blocked("identity_mismatch", reading.owner ?? "navigation_profile_unavailable");
    if (reading.path !== `/@${target.username}`) return blocked("missing_data", "profile_association");
    if (reading.ids.length === 0) return blocked("missing_data", "profile_id_unavailable");
    if (reading.ids.length !== 1 || reading.ids[0] !== target.id) return blocked("missing_data", "profile_id_association");
    if (reading.followedBy.some(value => !value)) return blocked("missing_data", "profile_not_a_follower");
    return { status: "ok", value: reading };
  }
  const stateOf = (reading: ProfileReading): BrowserResult<ProfileFollowState> => {
    switch (reading.state) {
      case "ready": return { status: "ok", value: "ready" };
      case "following": return { status: "ok", value: "already" };
      case "requested": return { status: "ok", value: "requested" };
      case "missing": case "ambiguous": return blocked("missing_data", `profile_follow_control_${reading.state}`);
      default: { const impossible: never = reading.state; throw new TypeError(`Unexpected profile state: ${typeof impossible}`); }
    }
  };
  return {
    followers: maxPages => context.run(async () => {
      if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_FOLLOWER_PAGES) return blocked("invalid_input", "followers_pages");
      await context.navigate(`${context.origin}/@${expected}`);
      const opened = await page.evaluate(openFollowersDialog, { origin: context.origin, username: expected });
      if (opened !== "opened") return blocked("missing_data", `followers_${opened}`);
      const raw = await page.evaluate(collectFollowers, { origin: context.origin, username: expected, browserId: context.expectedBrowserId,
        maxPages, first: 20, timeoutMs: 15_000 });
      return parseFollowerScan(raw, { username: expected, browserId: context.expectedBrowserId });
    }),
    planFollowBack: target => context.run(async () => {
      if (!valid(target)) return blocked("invalid_input", "follow_back_target");
      const reading = await profile(target, false);
      return reading.status === "blocked" ? reading : stateOf(reading.value);
    }),
    followBack: async target => {
      if (!valid(target)) return blocked("invalid_input", "follow_back_target");
      const key = `profile-follow:${target.id}`;
      if (context.uncertain.has(key)) return { status: "uncertain" };
      let attempted = false;
      const result = await context.run(async (): Promise<BrowserResult<"done" | "already" | "requested" | "uncertain">> => {
        const before = await profile(target, true);
        if (before.status === "blocked") return before;
        const state = stateOf(before.value);
        if (state.status === "blocked") return state;
        if (state.value === "already" || state.value === "requested") return { status: "ok", value: state.value };
        if (before.value.point === null) return blocked("missing_data", "profile_follow_control_unavailable");
        using receipt = await observeMutation(context.sdk, page, "follow");
        attempted = true;
        context.uncertain.add(key);
        // A press the guard did not confirm may still have reached the provider: never a safe pre-dispatch rejection.
        if (!(await pointerClick(page, before.value.point))) return { status: "ok", value: "uncertain" };
        const ack = await receipt.outcome;
        if (ack === "rejected") return { status: "ok", value: "uncertain" };
        const after = await profile(target, false);
        if (after.status === "blocked") return { status: "ok", value: "uncertain" };
        // Without an observed response only provider-persisted state settles, and then never as our own new effect.
        const settled = after.value.state === "following" ? (ack === "accepted" ? "done" : "already") :
          after.value.state === "requested" ? "requested" : "uncertain";
        if (settled !== "uncertain") context.uncertain.delete(key);
        return { status: "ok", value: settled };
      });
      return result.status === "ok" ? { status: result.value } : attempted ? { status: "uncertain" } : result;
    },
  };
}
