/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { observeMutation } from "./browser-network";
import type { BrowserCandidate, BrowserCommentResult, Page, Sdk } from "./browser";
import { nestedReplyReceipt, readReplyPage } from "./browser-comments";
import type { IncomingComment } from "./browser-comments";
export { dispatchRepost } from "./browser-repost";

type PostContext = { readonly owner: string; readonly candidate: BrowserCandidate };
type CommentContext = PostContext & { readonly text: string } & (
  | { readonly ancestors?: undefined; readonly incoming?: undefined }
  | { readonly ancestors: readonly string[]; readonly incoming: IncomingComment }
);

/** Only the inline composer on this exact parent; never a standalone-post dialog. */
export function inspectComposer(input: CommentContext & { readonly submit: boolean }): boolean {
  const owners = new Set([...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')]
    .map(a => a.getAttribute("href")?.replace(/^\/@/, "").replace(/\/$/, "")));
  const visible = (el: Element): el is HTMLElement => el instanceof HTMLElement && el.getClientRects().length > 0;
  if (owners.size !== 1 || !owners.has(input.owner) ||
    location.pathname.replace(/\/$/, "") !== new URL(input.candidate.permalink).pathname ||
    [...document.querySelectorAll('[role="dialog"]')].some(visible)) return false;
  const editors = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible);
  const editor = editors.length === 1 ? editors[0] : undefined;
  if (!editor) return false;
  if (input.ancestors !== undefined) {
    const before = [...document.querySelectorAll('a[href*="/post/"]:has(time)')]
      .filter(a => (a.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
      .map(a => a.getAttribute("href") ?? "");
    const paths = [...new Set(before)].slice(-input.ancestors.length);
    if (paths.length !== input.ancestors.length || paths.some((path, index) => path !== input.ancestors?.[index])) return false;
  }
  if (!input.submit) {
    if (editor.textContent?.trim()) return false;
    return true;
  }
  if (editor.textContent !== input.text) return false;
  for (let root = editor.parentElement; root; root = root.parentElement) {
    if (root.querySelectorAll('[contenteditable="true"]').length > 1) return false;
    const controls = [...root.querySelectorAll('button,[role="button"]')].filter(visible);
    if (!controls.some(el => /^(Expand composer|작성창 펼치기)$/.test(el.getAttribute("aria-label") ?? ""))) continue;
    const choices = controls
      .filter(el => /^(Reply|답글|답글 달기)$/.test(el.textContent?.trim() ?? "") &&
        el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
    if (choices.length === 1 && choices[0]) { choices[0].click(); return true; }
    return false;
  }
  return false;
}

function waitForComment(input: CommentContext): Promise<string | null> {
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const find = (): string | null => {
    const matches = new Set<string>();
    for (const a of document.querySelectorAll<HTMLAnchorElement>(`a[href^="/@${input.owner}/post/"]`)) {
      if (!a.querySelector("time") || !/^\/@[\w.]+\/post\/[\w-]+$/.test(a.getAttribute("href") ?? "")) continue;
      for (let root = a.parentElement; root; root = root.parentElement) {
        const paths = new Set([...root.querySelectorAll('a[href*="/post/"]:has(time)')].map(link => link.getAttribute("href")));
        if (paths.size > 1) break;
        if (normalize(root.textContent ?? "").includes(normalize(input.text))) { matches.add(a.href); break; }
      }
    }
    return matches.size === 1 ? [...matches][0] ?? null : null;
  };
  return new Promise(resolve => {
    const finish = (permalink: string | null) => { observer.disconnect(); clearTimeout(timer); resolve(permalink); };
    const inspect = () => { const permalink = find(); if (permalink) finish(permalink); };
    const observer = new MutationObserver(inspect);
    const timer = setTimeout(() => finish(null), 15_000);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    inspect();
  });
}

/** Top ranking can hide a fresh reply on the parent page. The author's own replies tab lists it; only a unique, exact candidate is returned. */
export function locateOwnReply(input: CommentContext): string | null {
  const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const paths = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!record(value)) return;
    const info = value["text_post_app_info"], caption = value["caption"], user = value["user"], code = value["code"];
    if (typeof code === "string" && /^[\w-]+$/.test(code) && typeof value["fbid"] === "string" && /^[1-9]\d{0,63}$/.test(value["fbid"]) &&
      record(user) && user["username"] === input.owner && record(caption) && caption["text"] === input.text &&
      record(info) && info["is_reply"] === true && record(info["reply_to_author"]) &&
      info["reply_to_author"]["username"] === input.candidate.username) paths.add(`/@${input.owner}/post/${code}`);
    Object.values(value).filter(item => typeof item === "object" && item !== null).forEach(visit);
  };
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    if (!script.textContent?.includes(input.owner)) continue;
    try { const value: unknown = JSON.parse(script.textContent); visit(value); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return paths.size === 1 ? [...paths][0] ?? null : null;
}

/** The child's data script and the parent's timed link hydrate separately, so the check waits on DOM changes for a bounded time. */
export function verifyComment(input: CommentContext & { readonly permalink: string; readonly since: number }): Promise<boolean> {
  const check = (): boolean => {
  if (location.pathname !== new URL(input.permalink).pathname) return false;
  const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const code = new URL(input.permalink).pathname.split("/").at(-1);
  let matched = false;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!record(value)) return;
    const info = value["text_post_app_info"], caption = value["caption"], user = value["user"];
    if (value["code"] === code && typeof value["fbid"] === "string" && /^[1-9]\d{0,63}$/.test(value["fbid"]) &&
      record(user) && user["username"] === input.owner && record(caption) &&
      caption["text"] === input.text && typeof value["taken_at"] === "number" && value["taken_at"] * 1000 >= input.since &&
      record(info) && info["is_reply"] === true &&
      record(info["reply_to_author"]) && info["reply_to_author"]["username"] === input.candidate.username) matched = true;
    Object.values(value).filter(item => typeof item === "object" && item !== null).forEach(visit);
  };
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    if (!code || !script.textContent?.includes(code)) continue;
    try { const value: unknown = JSON.parse(script.textContent); visit(value); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const parent = new URL(input.candidate.permalink).pathname;
  return matched && [...document.querySelectorAll("a")].some(a => a.getAttribute("href") === parent && a.querySelector("time"));
  };
  return new Promise(resolve => {
    if (check()) { resolve(true); return; }
    const finish = (value: boolean) => { observer.disconnect(); clearTimeout(timer); resolve(value); };
    const observer = new MutationObserver(() => { if (check()) finish(true); });
    const timer = setTimeout(() => finish(check()), 10_000);
    observer.observe(document, { childList: true, subtree: true, characterData: true });
  });
}

/** A reply page that renders no parent link still embeds both posts: bind the exact own child to the parent id and return
 * the parent's post code. Waits on DOM changes for a bounded time. */
export function ownReplyParentCode(input: { readonly code: string; readonly owner: string; readonly text: string;
  readonly parentUsername: string; readonly parentId: string; readonly since: number }): Promise<string | null> {
  const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const name = (user: unknown): string | null => record(user) && typeof user["username"] === "string" ? user["username"].toLowerCase() : null;
  const scan = (): string | null => {
    const found: { child: boolean; parent: string | null } = { child: false, parent: null };
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (!record(value)) return;
      const caption = value["caption"], info = value["text_post_app_info"];
      if (value["code"] === input.code && name(value["user"]) === input.owner.toLowerCase() && record(caption) && caption["text"] === input.text &&
        typeof value["taken_at"] === "number" && value["taken_at"] * 1000 >= input.since && record(info) &&
        name(info["reply_to_author"]) === input.parentUsername) found.child = true;
      if (value["fbid"] === input.parentId && typeof value["code"] === "string" && name(value["user"]) === input.parentUsername) found.parent = value["code"];
      Object.values(value).forEach(item => { if (typeof item === "object" && item !== null) visit(item); });
    };
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      const text = script.textContent ?? "";
      if (!text.includes(input.code) && !text.includes(input.parentId)) continue;
      try { visit(JSON.parse(text)); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    return found.child ? found.parent : null;
  };
  return new Promise(resolve => {
    const first = scan();
    if (first !== null) { resolve(first); return; }
    const finish = (value: string | null): void => { observer.disconnect(); clearTimeout(timer); resolve(value); };
    const observer = new MutationObserver(() => { const value = scan(); if (value !== null) finish(value); });
    const timer = setTimeout(() => finish(scan()), 10_000);
    observer.observe(document, { childList: true, subtree: true });
  });
}

/** Read-only confirmation loads: the first plus at most two re-reads. Only navigation repeats; the reply is never dispatched again. */
const CONFIRM_LOADS = 3;

/** A bounded DOM wait; a missed hydration is an absent signal for the caller to re-read, not an error. */
async function appears(page: Page, selector: string): Promise<boolean> {
  try { await page.locator(selector).first().waitFor({ state: "attached", timeout: 15_000 }); return true; }
  catch (error) { if (error instanceof Error) return false; throw error; }
}

/** The author's own replies tab, re-loaded at most twice when the fresh reply is not listed yet. */
async function findOwnReply(page: Page, input: CommentContext): Promise<string | null> {
  for (let load = 0; load < CONFIRM_LOADS; load++) {
    await page.goto(new URL(`/@${input.owner}/replies`, input.candidate.permalink).href);
    if (!(await appears(page, 'a[href*="/post/"]'))) continue;
    const path = await page.evaluate(locateOwnReply, input);
    if (path) return new URL(path, input.candidate.permalink).href;
  }
  return null;
}

/** Exact child proof, re-loaded at most twice when its parent link or data did not hydrate on a load. */
async function confirmChild(page: Page, input: CommentContext, proof: { readonly permalink: string; readonly since: number }): Promise<BrowserCommentResult> {
  const { permalink, since } = proof, parent = new URL(input.candidate.permalink).pathname;
  for (let load = 0; load < CONFIRM_LOADS; load++) {
    await page.goto(permalink);
    if (!(await appears(page, `a[href="${parent}"]:has(time)`))) continue;
    if (input.incoming !== undefined) {
      const path = new URL(permalink).pathname;
      const reading = await page.evaluate(readReplyPage, { path, code: path.split("/").at(-1) ?? "", parent, waitMs: 10_000 });
      const receipt = nestedReplyReceipt(input.owner, { comment: input.incoming, text: input.text, since, path }, reading);
      if (receipt.status === "ok") return { status: "done", permalink: receipt.permalink };
    } else if (await page.evaluate(verifyComment, { ...input, permalink, since })) return { status: "done", permalink };
  }
  if (input.incoming === undefined) {
    const bound = await page.evaluate(ownReplyParentCode, { code: new URL(permalink).pathname.split("/").at(-1) ?? "", owner: input.owner,
      text: input.text, parentUsername: input.candidate.username.toLowerCase(), parentId: input.candidate.id, since });
    if (bound !== null) return { status: "done", permalink };
  }
  return { status: "uncertain" };
}

/** Caller has already saved an intent and checked current identity/parent metadata. */
export async function replyToPost(page: Page, sdk: Sdk, input: CommentContext, now: () => number = Date.now): Promise<BrowserCommentResult> {
  if (input.incoming !== undefined && (input.incoming.evidence.replyId !== input.candidate.id ||
    input.incoming.evidence.replyPermalink !== input.candidate.permalink || input.incoming.evidence.commenter !== input.candidate.username ||
    input.incoming.body !== input.candidate.text)) return { status: "blocked", reason: "invalid_input", detail: "incoming_comment_context" };
  await page.locator('[contenteditable="true"][role="textbox"]').first().waitFor({ state: "attached", timeout: 15_000 });
  if (!(await page.evaluate(inspectComposer, { ...input, submit: false }))) {
    return { status: "blocked", reason: "missing_data", detail: "empty_parent_reply_composer" };
  }
  await page.locator('[contenteditable="true"][role="textbox"]').fill(input.text);
  using receipt = await observeMutation(sdk, page, "reply");
  // Lower bound for the canonical child's creation time; tolerates clock skew but rejects a stale identical reply.
  const since = now() - 300_000;
  const clicked = await page.evaluate(inspectComposer, { ...input, submit: true });
  await receipt.confirmed;
  if (!clicked) return { status: "uncertain" };
  // A fresh persisted reply page can settle a lost mutation receipt. Never
  // treat optimistic composer/list text alone as confirmation.
  await page.goto(input.candidate.permalink);
  const permalink = (await page.evaluate(waitForComment, input)) ?? await findOwnReply(page, input);
  return permalink ? confirmChild(page, input, { permalink, since }) : { status: "uncertain" };
}
