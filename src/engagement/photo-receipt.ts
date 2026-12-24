/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { PhotoCheck } from "./browser-photo-composer";
export type PhotoReceipt = {
  readonly id: string;
  readonly permalink: string;
  readonly authorId: string;
  readonly takenAt: number;
  readonly imageUrl: string;
};
export type ReceiptCheck = Omit<PhotoCheck, "imageSha256"> & {
  readonly providerId?: string;
  readonly attemptedAt: number;
  readonly permalink?: string;
  readonly wait: boolean;
};

/** Public observation only; callers need separate configure-response evidence to bind a selected asset. */
export function observePhotoReceipt(input: ReceiptCheck): Promise<PhotoReceipt | null> {
  const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const find = (): PhotoReceipt | null => {
    const path = input.permalink ? new URL(input.permalink).pathname : `/@${input.owner}`;
    if (location.origin !== "https://www.threads.com" || location.search || location.hash ||
      location.pathname.replace(/\/$/, "") !== path) return null;
    const owners = new Set([...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')]
      .map(a => /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase()));
    if (owners.size !== 1 || !owners.has(input.owner)) return null;
    const found = new Map<string, PhotoReceipt>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (!record(value)) return;
      const user = value["user"], caption = value["caption"], info = value["text_post_app_info"];
      const share = record(info) ? info["share_info"] : null;
      const images = value["image_versions2"];
      const candidates: readonly unknown[] = record(images) && Array.isArray(images["candidates"]) ? images["candidates"] : [];
      const image = candidates.find(candidate => record(candidate) && typeof candidate["url"] === "string" &&
        /^https:\/\/[^/]+\//.test(candidate["url"]) && typeof candidate["width"] === "number" && candidate["width"] > 0 &&
        typeof candidate["height"] === "number" && candidate["height"] > 0);
      if (record(user) && user["username"] === input.owner &&
        (user["pk"] ?? user["id"]) === input.browserUserId && record(caption) && caption["text"] === input.text &&
        typeof value["fbid"] === "string" && /^[1-9]\d{0,63}$/.test(value["fbid"]) &&
        typeof value["code"] === "string" && /^[\w-]+$/.test(value["code"]) &&
        typeof value["taken_at"] === "number" && Number.isSafeInteger(value["taken_at"]) &&
        value["taken_at"] * 1000 >= input.attemptedAt - 1000 && value["taken_at"] * 1000 <= Date.now() + 1000 &&
        value["media_type"] === 1 && value["carousel_media"] === null && !value["video_versions"] &&
        record(image) && typeof image["url"] === "string" &&
        record(info) && info["is_reply"] === false && info["reply_to_author"] === null &&
        record(share) && share["reposted_post"] === null && share["quoted_post"] === null && share["quoted_attachment_post"] === null) {
        const permalink = `https://www.threads.com/@${input.owner}/post/${value["code"]}`;
        if ((!input.permalink || permalink === input.permalink) && (!input.providerId || value["fbid"] === input.providerId)) {
          found.set(value["fbid"], { id: value["fbid"], permalink, authorId: input.browserUserId,
            takenAt: value["taken_at"] * 1000, imageUrl: image["url"] });
        }
      }
      Object.values(value).filter(item => typeof item === "object" && item !== null).forEach(visit);
    };
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      if (!script.textContent?.includes(input.owner)) continue;
      try { const value: unknown = JSON.parse(script.textContent); visit(value); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    return found.size === 1 ? [...found.values()][0] ?? null : null;
  };
  if (!input.wait) return Promise.resolve(find());
  return new Promise(resolve => {
    const finish = (receipt: PhotoReceipt | null) => { observer.disconnect(); clearTimeout(timer); resolve(receipt); };
    const inspect = () => { const receipt = find(); if (receipt) finish(receipt); };
    const observer = new MutationObserver(inspect);
    const timer = setTimeout(() => finish(null), 15_000);
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    inspect();
  });
}
