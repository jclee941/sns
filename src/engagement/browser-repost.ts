/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { BrowserBlocked, BrowserCandidate, Page } from "./browser";

type PostContext = { readonly owner: string; readonly candidate: BrowserCandidate };
type Point = { readonly x: number; readonly y: number; readonly followDialog?: boolean };
export type NativeDispatch = { readonly status: "dispatched" | "uncertain" } | BrowserBlocked;
const notDispatched = (detail: string): BrowserBlocked => ({ status: "blocked", reason: "missing_data", detail });

/** Runs in the owned page. A mounted portal is not ready until its stable center is an actual hit target. */
export function locateRepostControl(input: PostContext & { readonly control: "trigger" | "choice" | "follow" | "follow-confirm" | "like" }): Promise<Point | null> {
  const path = new URL(input.candidate.permalink).pathname;
  const identityMatches = () => {
    const owners = new Set([...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')]
      .map(a => a.getAttribute("href")?.replace(/^\/@/, "").replace(/\/$/, "")));
    return owners.size === 1 && owners.has(input.owner) && location.pathname.replace(/\/$/, "") === path;
  };
  if (!identityMatches()) return Promise.resolve(null);
  const find = (): HTMLElement | null => {
    if (input.control === "follow") {
      const direct = new Set<HTMLElement>();
      for (const anchor of document.querySelectorAll(`a[href="/@${input.candidate.username}"]`)) {
        for (let root = anchor.parentElement; root; root = root.parentElement) {
          const profiles = [...root.querySelectorAll('a[href^="/@"]')].map(a => a.getAttribute("href") ?? "");
          if (profiles.some(href => !href.startsWith(`/@${input.candidate.username}/`) && href !== `/@${input.candidate.username}`)) break;
          const buttons = [...root.querySelectorAll('button,[role="button"]')].filter((el): el is HTMLElement =>
            el instanceof HTMLElement && el.getClientRects().length > 0);
          const label = (el: HTMLElement) => el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "";
          if (!buttons.some(button => /^(Message|Mention|메시지|언급)$/.test(label(button)))) continue;
          for (const button of buttons.filter(button => /^(Follow|Follow back|팔로우)$/.test(label(button)) &&
            button.getAttribute("aria-disabled") !== "true" && !button.hasAttribute("disabled"))) direct.add(button);
          break;
        }
      }
      if (direct.size > 0) return direct.size === 1 ? [...direct][0] ?? null : null;
    }
    if (input.control === "follow-confirm") {
      const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(dialog => dialog.getClientRects().length > 0 &&
        dialog.querySelector(`a[href="/@${input.candidate.username}"]`) !== null);
      if (dialogs.length !== 1) return null;
      const buttons = [...dialogs[0].querySelectorAll('button,[role="button"]')].filter((el): el is HTMLElement =>
        el instanceof HTMLElement && el.getClientRects().length > 0 &&
        /^(Follow|Follow back|팔로우)$/.test(el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "") &&
        el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
      const choices = buttons.filter(button => !buttons.some(child => child !== button && button.contains(child)));
      return choices.length === 1 ? choices[0] ?? null : null;
    }
    if (input.control === "choice") {
      const choices = [...document.querySelectorAll('[role="menuitem"]')]
        .filter((el): el is HTMLElement => el instanceof HTMLElement && el.getClientRects().length > 0 &&
          /^(Repost|리포스트)$/.test(el.getAttribute("aria-label") ??
            el.querySelector("span")?.textContent?.trim() ?? el.textContent?.trim() ?? "") &&
          el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
      return choices.length === 1 ? choices[0] ?? null : null;
    }
    for (const anchor of document.querySelectorAll(`a[href="${path}"]:has(time)`)) {
      for (let root = anchor.parentElement; root; root = root.parentElement) {
        if (input.control === "follow" && root.getAttribute("role") === "region") break;
        const posts = [...root.querySelectorAll('a[href*="/post/"]')];
        if (posts.some(a => a.getAttribute("href") !== path && a.getAttribute("href") !== `${path}/media`)) break;
        const pattern = input.control === "follow" ? /^(Follow|팔로우)$/ :
          input.control === "like" ? /^(Like|좋아요)(\d.*)?$/ : /^(Repost|리포스트)(\d.*)?$/;
        const buttons = [...root.querySelectorAll('button,[role="button"]')].filter((el): el is HTMLElement =>
          el instanceof HTMLElement && el.getClientRects().length > 0 &&
          (input.control !== "trigger" || ["dialog", "menu"].includes(el.getAttribute("aria-haspopup") ?? "")) &&
          el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled") &&
          pattern.test(el.getAttribute("aria-label") ?? el.querySelector("svg[aria-label]")?.getAttribute("aria-label") ??
            el.querySelector("svg[title]")?.getAttribute("title") ?? el.textContent?.trim() ?? ""));
        const scoped = input.control === "follow" ? buttons.filter(button => !buttons.some(child => child !== button && button.contains(child))) : buttons;
        if (scoped.length) return scoped.length === 1 ? scoped[0] ?? null : null;
      }
    }
    return null;
  };
  return new Promise(resolve => {
    let frame = 0, scrolled: HTMLElement | null = null;
    let previous: { readonly element: HTMLElement; readonly box: string } | null = null;
    const finish = (point: Point | null) => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      if (point) {
        let cancelled = false, clicked = false;
        const events = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"];
        const cleanup = () => { for (const type of events) window.removeEventListener(type, guard, true); };
        const guard = (event: Event) => {
          if (!event.isTrusted) return;
          const element = find();
          if (!cancelled && identityMatches() && element && event.target instanceof Node && element.contains(event.target)) {
            if (event.type === "click") clicked = true;
          } else {
            cancelled = true;
            event.preventDefault();
            event.stopImmediatePropagation();
          }
          if (event.type === "click") cleanup();
        };
        for (const type of events) window.addEventListener(type, guard, { capture: true, passive: false });
        Reflect.set(window, "__snsRepostInput", { finish: () => { cleanup(); return !cancelled && clicked; } });
      }
      resolve(point);
    };
    const inspect = () => {
      if (!identityMatches()) { finish(null); return; }
      const element = find();
      if (element) {
        const box = element.getBoundingClientRect();
        if (scrolled !== element && (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth)) {
          scrolled = element;
          element.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" });
          previous = null;
        } else {
          const x = box.left + box.width / 2, y = box.top + box.height / 2;
          const hit = box.width > 0 && box.height > 0 && x >= 0 && y >= 0 && x < innerWidth && y < innerHeight
            ? document.elementFromPoint(x, y) : null;
          const key = `${box.left}:${box.top}:${box.width}:${box.height}`;
          if (hit && element.contains(hit)) {
            if (previous?.element === element && previous.box === key) {
              finish({ x, y, ...(input.control === "follow" ? {
                followDialog: element.querySelector('svg[aria-label="Follow"],svg[aria-label="팔로우"]') !== null,
              } : {}) }); return;
            }
            previous = { element, box: key };
          } else previous = null;
        }
      } else previous = null;
      frame = requestAnimationFrame(inspect);
    };
    const timer = setTimeout(() => finish(null), input.control === "choice" || input.control === "follow-confirm" ? 20_000 : 5000);
    frame = requestAnimationFrame(inspect);
  });
}

/** The capture listener verifies the event's actual target, not the coordinates measured before the pointer moved. */
export function completeRepostInput(): boolean {
  const state: unknown = Reflect.get(window, "__snsRepostInput");
  Reflect.deleteProperty(window, "__snsRepostInput");
  return typeof state === "object" && state !== null && "finish" in state && typeof state.finish === "function" && state.finish() === true;
}

async function pointerClick(page: Page, at: Point): Promise<boolean> {
  const sessionId = await page.resolveSessionId();
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y, button: "none", buttons: 0 }, sessionId);
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", buttons: 1, clickCount: 1 }, sessionId);
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", buttons: 0, clickCount: 1 }, sessionId);
  return page.evaluate(completeRepostInput, null);
}

/** Follow and like use the same exact-post, trusted-event guard as the repost choice. */
export async function dispatchPostAction(page: Page, input: PostContext & { readonly action: "follow" | "like" }): Promise<NativeDispatch> {
  const point = await page.evaluate(locateRepostControl, { ...input, control: input.action });
  if (point === null) return notDispatched("action_control_unavailable");
  if (!(await pointerClick(page, point))) {
    return point.followDialog ? notDispatched("follow_preview_cancelled") : { status: "uncertain" };
  }
  if (input.action !== "follow" || !point.followDialog) return { status: "dispatched" };
  const confirmation = await page.evaluate(locateRepostControl, { ...input, control: "follow-confirm" as const });
  if (confirmation === null) return { status: "uncertain" };
  return { status: await pointerClick(page, confirmation) ? "dispatched" : "uncertain" };
}

/** Caller has armed provider observation. Only the final, exact Repost choice is a public dispatch; never retry it. */
export async function dispatchRepost(page: Page, input: PostContext): Promise<NativeDispatch> {
  const trigger = await page.evaluate(locateRepostControl, { ...input, control: "trigger" as const });
  if (!trigger) return notDispatched("repost_control_unavailable");
  if (!(await pointerClick(page, trigger))) return notDispatched("repost_preview_cancelled");
  const choice = await page.evaluate(locateRepostControl, { ...input, control: "choice" as const });
  if (!choice) return notDispatched("repost_choice_unavailable");
  return { status: await pointerClick(page, choice) ? "dispatched" : "uncertain" };
}
