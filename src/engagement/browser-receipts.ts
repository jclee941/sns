import type { PhotoAdapter, ReaderFactory } from "../review/review-receipts";
import type { Sdk } from "./browser";
import { createPhotoPublisher } from "./browser-photo";
import { observePublishedOriginal } from "./browser-publish-dom";
import { loadOmowrightSdk, openOwnedTab } from "./browser-session";
import { observePhotoReceipt } from "./photo-receipt";

export async function loadPhotoAdapter(): Promise<PhotoAdapter> {
  return { createPhotoPublisher, observePhotoReceipt };
}

/** One SDK-owned tab: own profile (or the supplied canonical permalink), exact original/photo reader. */
export const createReceiptReader: ReaderFactory = async ({ cdpUrl, loaderPath, publication, attemptedAt, permalink, photoDispatch }) => {
  if (publication.kind === "photo" && photoDispatch === undefined && permalink === undefined) throw new TypeError("photo_dispatch_required");
  const omowright = await loadOmowrightSdk<Sdk>(loaderPath);
  const tab = await openOwnedTab(omowright, cdpUrl);
  const owner = publication.account.username;
  return {
    async read() {
      await tab.page.goto(photoDispatch?.permalink ?? permalink ?? `https://www.threads.com/@${owner}`);
      const check = { owner, text: publication.main, attemptedAt, wait: true as const, ...(permalink === undefined ? {} : { permalink }) };
      if (publication.kind === "photo") {
        const adapter = await loadPhotoAdapter();
        if (publication.media === null) return null;
        return tab.page.evaluate(adapter.observePhotoReceipt, { ...check, browserUserId: publication.account.browserUserId,
          providerId: photoDispatch?.postId, permalink: photoDispatch?.permalink ?? permalink });
      }
      const found = await tab.page.evaluate(observePublishedOriginal, check);
      return found === null ? null : { status: "published", ...found };
    },
    close: () => tab.close(),
  };
};
