import type { Page, Sdk } from "./browser";
import { loadOmowrightSdk, openOwnedTab, resolveOmowrightLoader } from "./browser-session";
import { inspectStandaloneComposer } from "./browser-publish-dom";
import { armPhotoAttachment, submitPhoto, verifyPhotoOwner } from "./browser-photo-composer";
import { observePhotoReceipt } from "./photo-receipt";
import type { PhotoReceipt } from "./photo-receipt";
import { configuredPhoto } from "./photo-dispatch";
import type { PhotoDispatch } from "./photo-dispatch";

/**
 * Internal transport only. Callers must have verified either immutable owner review or an explicit autonomous
 * workflow grant, plus the exact image hash, before creating a publisher; this module grants no publication authority.
 */
export type PhotoPublishOptions = {
  readonly sessionPath?: string;
  readonly cdpUrl: string;
  readonly username: string;
  readonly browserUserId: string;
  readonly caption: string;
  readonly imagePath: string;
  readonly imageSha256: string;
  readonly onDispatch?: (dispatch: PhotoDispatch) => Promise<void>;
};
export class PhotoTransportError extends Error {
  constructor(readonly reason: string) { super(`Photo transport: ${reason}`); }
}
export type PhotoPage = Omit<Page, "locator"> & {
  locator(selector: string): ReturnType<Page["locator"]> & { setInputFiles(path: string): Promise<void> };
};
type Connection = Awaited<ReturnType<Sdk["connect"]>>;
interface PhotoNetworkEntry {
  readonly method: string;
  readonly url: string;
  readonly status: number | null;
  readonly failed: boolean;
  readonly body?: string | null;
}
export type PhotoSdk = Omit<Sdk, "createAgentTabs" | "createNetworkSnoop"> & {
  createNetworkSnoop(page: Page, options: {
    readonly bodies: boolean;
    readonly maxBodyBytes?: number;
    readonly maxEntries: number;
    readonly match: (entry: PhotoNetworkEntry) => boolean;
  }): {
    waitFor(match: (entry: PhotoNetworkEntry) => boolean, options: { readonly timeoutMs: number }): Promise<PhotoNetworkEntry>;
    popJson(): readonly unknown[];
    pop(): readonly unknown[];
    dispose(): void;
  };
  createAgentTabs(connection: Connection): {
    create(url: string): Promise<{ readonly targetId: string; readonly page: PhotoPage }>;
    close(id: string): Promise<void>;
    dispose(options: { readonly closeOwned: false }): Promise<void>;
  };
};
export interface PhotoPublisher {
  prepare(): Promise<void>;
  submit(attemptedAt: number): Promise<PhotoReceipt | null>;
  close(): Promise<void>;
}
const PROFILE = 'a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])';

export async function createPhotoPublisher(options: PhotoPublishOptions, supplied?: PhotoSdk): Promise<PhotoPublisher> {
  const sdk = supplied ?? await loadOmowrightSdk<PhotoSdk>(resolveOmowrightLoader());
  const tab = await openOwnedTab(sdk, options.cdpUrl);
  const page = tab.page, owner = options.username;
  const check = { owner, browserUserId: options.browserUserId, text: options.caption, imageSha256: options.imageSha256 };
  let used = false, closed = false, prepared = false;
  return {
    async prepare() {
      if (closed || used || prepared) throw new PhotoTransportError("publisher_used");
      await page.goto(`https://www.threads.com/@${owner}`);
      await page.locator(PROFILE).first().waitFor({ state: "attached", timeout: 15_000 });
      if (!(await page.evaluate(verifyPhotoOwner, check))) throw new PhotoTransportError("browser_identity_mismatch");
      if (!(await page.evaluate(inspectStandaloneComposer, { owner, text: check.text, phase: "open" }))) {
        throw new PhotoTransportError("standalone_open");
      }
      await page.locator('[role="dialog"] [contenteditable="true"][role="textbox"]').first()
        .waitFor({ state: "attached", timeout: 15_000 });
      if (!(await page.evaluate(inspectStandaloneComposer, { owner, text: check.text, phase: "ready" }))) {
        throw new PhotoTransportError("standalone_ready");
      }
      await page.locator('[role="dialog"] [contenteditable="true"][role="textbox"]').fill(check.text);
      await page.locator('[role="dialog"] input[type="file"]').first().waitFor({ state: "attached", timeout: 15_000 });
      await page.evaluate(armPhotoAttachment, check);
      // Inspected SDK: string paths use ensurePath then DOM.setFileInputFiles on the browser host.
      await page.locator('[role="dialog"] input[type="file"]').setInputFiles(options.imagePath);
      if (!(await page.evaluate(() => window.__oneoffPhoto?.ready ?? Promise.resolve(false), undefined))) {
        throw new PhotoTransportError("attachment_not_ready");
      }
      prepared = true;
    },
    async submit(attemptedAt) {
      if (closed || used || !prepared) throw new PhotoTransportError("publisher_used");
      used = true;
      if (!(await page.evaluate(verifyPhotoOwner, check))) return null;
      await page.cdp.send("Network.enable", {}, await page.resolveSessionId());
      const snoop = sdk.createNetworkSnoop(page, { bodies: true, maxBodyBytes: 512 * 1024, maxEntries: 1,
        match: entry => entry.method === "POST" &&
          /^https:\/\/(?:[a-z0-9-]+\.)*threads\.(?:com|net)\/api\/v1\/media\/configure(?:_text_post_app_feed)?\/?(?:\?|$)/i.test(entry.url) });
      const response = snoop.waitFor(entry => entry.failed || (entry.status !== null && typeof entry.body === "string"), { timeoutMs: 15_000 }).then(entry => {
        if (entry.failed || entry.status === null || entry.status < 200 || entry.status >= 300) return null;
        const bodies = snoop.popJson();
        return bodies.length === 1 ? configuredPhoto(bodies[0], options, attemptedAt) : null;
      }).catch(error => {
        if (!(error instanceof Error)) throw error;
        return null;
      });
      try {
        if (!(await page.evaluate(submitPhoto, check))) return null;
        const dispatch = await response;
        if (dispatch === null) return null;
        await options.onDispatch?.(dispatch);
        await page.goto(`https://www.threads.com/@${owner}`);
        const receipt = await page.evaluate(observePhotoReceipt, { ...check, attemptedAt, wait: true });
        if (!receipt || receipt.id !== dispatch.postId || receipt.permalink !== dispatch.permalink) return null;
        await page.goto(receipt.permalink);
        const verified = await page.evaluate(observePhotoReceipt, { ...check, attemptedAt, permalink: receipt.permalink, wait: true });
        return verified?.id === receipt.id && verified.imageUrl === receipt.imageUrl ? verified : null;
      } finally { snoop.pop(); snoop.dispose(); }
    },
    async close() {
      if (closed) return;
      closed = true;
      await tab.close();
    },
  };
}
