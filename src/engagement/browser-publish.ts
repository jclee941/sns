import type { BrowserBlocked, Sdk } from "./browser";
import { loadOmowrightSdk, openOwnedTab } from "./browser-session";
import { observeMutation } from "./browser-network";
import { inspectStandaloneComposer, observePublishedOriginal } from "./browser-publish-dom";

export type BrowserPostResult =
  | { readonly status: "published"; readonly id: string; readonly permalink: string }
  | { readonly status: "uncertain" }
  | BrowserBlocked;
export interface ThreadsTextPublisher {
  publish(text: string): Promise<BrowserPostResult>;
  close(): Promise<void>;
}
const PROFILE = 'a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])';

/** One owned tab and one public dispatch; the caller durably reserves its draft. */
export async function createThreadsTextPublisher(options: {
  readonly cdpUrl: string;
  readonly loaderPath: string;
  readonly expectedUsername: string;
}): Promise<ThreadsTextPublisher> {
  const owner = options.expectedUsername.toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(owner)) throw new TypeError("Invalid expected owner");
  const omowright = await loadOmowrightSdk<Sdk>(options.loaderPath);
  const tab = await openOwnedTab(omowright, options.cdpUrl);
  const page = tab.page;
  let closed = false, busy = false, used = false;
  return {
    async publish(text) {
      if (closed) return { status: "blocked", reason: "closed", detail: "owned_page_closed" };
      if (busy || used) return { status: "blocked", reason: "browser_error", detail: "publisher_already_used" };
      if (!text.trim() || [...text].length > 500) return { status: "blocked", reason: "invalid_input", detail: "post_text" };
      busy = true;
      let dispatchStarted = false;
      try {
        await page.goto(`https://www.threads.com/@${owner}`);
        await page.locator(PROFILE).first().waitFor({ state: "attached", timeout: 15_000 });
        if (!(await page.evaluate(inspectStandaloneComposer, { owner, text, phase: "open" }))) {
          return { status: "blocked", reason: "missing_data", detail: "owned_standalone_composer" };
        }
        await page.locator('[role="dialog"] [contenteditable="true"][role="textbox"]')
          .first().waitFor({ state: "attached", timeout: 15_000 });
        if (!(await page.evaluate(inspectStandaloneComposer, { owner, text, phase: "ready" }))) {
          return { status: "blocked", reason: "missing_data", detail: "empty_standalone_composer" };
        }
        await page.locator('[role="dialog"] [contenteditable="true"][role="textbox"]').fill(text);
        using network = await observeMutation(omowright, page, "reply");
        const attemptedAt = Date.now();
        dispatchStarted = true;
        const clicked = await page.evaluate(inspectStandaloneComposer, { owner, text, phase: "submit" });
        used = clicked;
        if (!clicked) {
          dispatchStarted = false;
          return { status: "blocked", reason: "missing_data", detail: "standalone_submit_not_dispatched" };
        }
        await network.confirmed;
        await page.goto(`https://www.threads.com/@${owner}`);
        const receipt = await page.evaluate(observePublishedOriginal, { owner, text, attemptedAt, wait: true });
        if (!receipt) return { status: "uncertain" };
        await page.goto(receipt.permalink);
        const verified = await page.evaluate(observePublishedOriginal, { owner, text, attemptedAt,
          permalink: receipt.permalink, wait: true });
        return verified?.id === receipt.id ? { status: "published", ...receipt } : { status: "uncertain" };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return dispatchStarted ? { status: "uncertain" } :
          { status: "blocked", reason: "browser_error", detail: error.name };
      } finally { busy = false; }
    },
    async close() {
      if (closed) return;
      if (busy) throw new TypeError("Cannot close an active publisher");
      closed = true;
      await tab.close();
    },
  };
}
