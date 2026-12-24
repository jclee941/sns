import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PhotoDispatch } from "../../../src/engagement/photo-dispatch";
import type { ReviewPublication } from "../../../src/review/review-types";
import type { ReaderOptions } from "../../../src/review/review-receipts";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const NOW = 1_793_548_800_000;
export const OWNER = { webId: "10001", username: "review_fixture" };
export const PK = "20000001001", FBID = "90000009001", TEXT = "Exact selected standalone text";
export const IMAGE = "https://scontent.cdninstagram.com/synthetic/photo.jpg", HASH = "a".repeat(64);
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export function code(pk: string): string {
  let rest = BigInt(pk), result = "";
  do { result = alphabet[Number(rest % 64n)] + result; rest /= 64n; } while (rest);
  return result;
}
export const PERMALINK = `https://www.threads.com/@${OWNER.username}/post/${code(PK)}`;
export function media(pk = PK, fbid = FBID) {
  return {
    pk, fbid, id: `opaque-relay:${pk}`, code: code(pk), caption: { text: TEXT }, taken_at: NOW / 1000,
    media_type: 19, carousel_media: null, video_versions: null, has_liked: false,
    user: { pk: OWNER.webId, username: OWNER.username },
    image_versions2: { candidates: [{ url: IMAGE, width: 200, height: 300 }] },
    text_post_app_info: {
      is_reply: false, reply_to_author: null, can_reply: true, has_viewer_replied: false,
      share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null, is_reposted_by_viewer: false },
    },
  };
}
export type Media = ReturnType<typeof media>;
export const photo = () => ({ ...media(), media_type: 1 });
export function publication(kind: "text" | "photo" = "text"): ReviewPublication {
  return {
    draftId: "review-eunji-synthetic", persona: "eunji", kind, main: TEXT,
    contentHash: "b".repeat(64), approvalHash: "c".repeat(64),
    account: { namespace: "app", id: "70007", username: OWNER.username, browserUserId: OWNER.webId },
    media: kind === "text" ? null : { path: "/private/not-read.png", sha256: HASH, mimeType: "image/png", referenceSha256: [] },
    ownerMessage: { source: "telegram-owner", reference: "synthetic", text: "synthetic owner decision",
      at: new Date(NOW - 10_000).toISOString(), userId: "30003", chatId: "-40004", threadId: 5 },
  };
}
export function readerOptions(kind: "text" | "photo" = "text"): ReaderOptions {
  return { cdpUrl: "invalid://unused", loaderPath: "/must-not-import", publication: publication(kind), attemptedAt: NOW };
}
export function dispatch(): PhotoDispatch {
  return { version: 1, source: "configure-response", imageSha256: HASH, postId: FBID,
    permalink: PERMALINK, authorId: OWNER.webId, attemptedAt: NOW };
}
export function bootstrap(viewer = OWNER): string {
  return `<script type="application/json">${JSON.stringify([
    ["BarcelonaSharedData", [], { viewer: { id: viewer.webId, username: viewer.username } }],
    ["CurrentUserInitialData", [], { USER_ID: "0" }], ["RelayAPIConfigDefaults", [], { actorID: "50005" }],
    ["DTSGInitialData", [], { token: "synthetic_dtsg" }], ["LSD", [], { token: "synthetic_lsd" }],
    ["InstagramSecurityConfig", [], { csrf_token: "synthetic_html_csrf" }],
    ["SprinkleConfig", [], { param_name: "jazoest", should_randomize: false, version: 2 }],
  ])}</script>`;
}
type Step = "bootstrap" | "viewer" | "configure" | "target" | "user" | "posts";
type Wire = {
  steps: Step[]; requests: Request[]; forms: URLSearchParams[];
  viewer: typeof OWNER; canonical: () => unknown; listed: () => readonly unknown[];
  intercept?: (step: Step, request: Request) => Promise<Response | undefined>;
};
const operations: Readonly<Record<string, { readonly step: Step; readonly id: string; readonly path: string }>> = {
  BarcelonaActivityFeedPageViewerQuery: { step: "viewer", id: "38643407585302797", path: "/api/graphql" },
  BarcelonaPostPageTargetQuery: { step: "target", id: "28873012262365569", path: "/api/graphql" },
  BarcelonaUserDialogByUsernameQuery: { step: "user", id: "28745946068402217", path: "/api/graphql" },
  BarcelonaProfileThreadsTabDirectQuery: { step: "posts", id: "39634282946217079", path: "/api/graphql" },
};
const connection = (posts: readonly unknown[]) => ({
  edges: posts.map(post => ({ node: { thread_items: [{ post }] } })),
  page_info: { has_next_page: false, end_cursor: null },
});
export async function world() {
  const root = await createTempDir("api-review-"), sessionPath = join(root, "session.json");
  await writeFile(sessionPath, JSON.stringify({
    version: 1, account: OWNER, capturedAt: NOW - 1000, expiresAt: NOW + 100_000,
    cookie: `sessionid=synthetic_session; csrftoken=synthetic_cookie_csrf; ds_user_id=${OWNER.webId}`,
  }), { mode: 0o600 });
  await chmod(sessionPath, 0o600);
  const wire: Wire = { steps: [], requests: [], forms: [], viewer: OWNER, canonical: media, listed: () => [media()] };
  const settings = {
    sessionPath, now: () => NOW,
    fetch: async (request: Request): Promise<Response> => {
      wire.requests.push(request.clone());
      const url = new URL(request.url);
      if (url.origin !== "https://www.threads.com") throw new Error("Unexpected HTTP origin");
      let step: Step;
      if (request.method === "GET" && url.pathname === `/@${OWNER.username}`) step = "bootstrap";
      else if (request.method === "POST" && url.pathname === "/api/v1/media/configure_text_only_post/") {
        step = "configure"; wire.forms.push(new URLSearchParams(await request.clone().text()));
      } else {
        const form = new URLSearchParams(await request.clone().text());
        const operation = operations[form.get("fb_api_req_friendly_name") ?? ""];
        if (request.method !== "POST" || !operation || operation.path !== url.pathname || operation.id !== form.get("doc_id")) {
          throw new Error(`Unexpected wire request: ${request.method} ${url.pathname}`);
        }
        step = operation.step;
      }
      wire.steps.push(step);
      const intercepted = await wire.intercept?.(step, request);
      if (intercepted !== undefined) return intercepted;
      const viewer = { user: { id: wire.viewer.webId, username: wire.viewer.username } };
      switch (step) {
        case "bootstrap": return new Response(bootstrap(wire.viewer));
        case "viewer": return Response.json({ data: { viewer } });
        case "configure": return Response.json({ status: "ok", media: { pk: PK, code: code(PK), permalink: PERMALINK } });
        case "target": return Response.json({ data: { viewer, media: wire.canonical() } });
        case "user": return Response.json({ data: { user: { pk: OWNER.webId, username: OWNER.username } } });
        case "posts": return Response.json({ data: {
          viewer, xdt_text_app_user: { id: OWNER.webId }, mediaData: connection(wire.listed()),
        } });
      }
    },
  };
  return { root, settings, wire, options: { expectedUsername: OWNER.username, browserUserId: OWNER.webId },
    cleanup: () => removeTempDir(root) };
}

export const invalidCanonical: Readonly<Record<string, (post: Media) => unknown>> = {
  owner: post => ({ ...post, user: { ...post.user, pk: "99999" } }),
  username: post => ({ ...post, user: { ...post.user, username: "different" } }),
  caption: post => ({ ...post, caption: { text: "different" } }),
  old: post => ({ ...post, taken_at: NOW / 1000 - 2 }),
  future: post => ({ ...post, taken_at: NOW / 1000 + 2 }),
  reply: post => ({ ...post, text_post_app_info: { ...post.text_post_app_info, is_reply: true } }),
  parent: post => ({ ...post, text_post_app_info: { ...post.text_post_app_info, reply_to_author: { username: "parent" } } }),
  missing_parent: post => {
    const copy = structuredClone(post); Reflect.deleteProperty(copy.text_post_app_info, "reply_to_author"); return copy;
  },
  malformed_parent: post => ({ ...post, text_post_app_info: { ...post.text_post_app_info, reply_to_author: {} } }),
  level: post => ({ ...post, text_post_app_info: { ...post.text_post_app_info, reply_level: 1 } }),
  malformed_level: post => ({ ...post, text_post_app_info: { ...post.text_post_app_info, reply_level: "0" } }),
  quote: post => ({ ...post, text_post_app_info: { ...post.text_post_app_info,
    share_info: { ...post.text_post_app_info.share_info, quoted_post: { id: "999" } } } }),
  repost: post => ({ ...post, text_post_app_info: { ...post.text_post_app_info,
    share_info: { ...post.text_post_app_info.share_info, reposted_post: { id: "999" } } } }),
  carousel: post => ({ ...post, carousel_media: [] }),
  video: post => ({ ...post, video_versions: [{ url: IMAGE }] }),
  media: post => ({ ...post, media_type: 1 }),
  id: post => ({ ...post, fbid: "not-numeric" }),
  permalink: post => ({ ...post, code: code("20000001002") }),
};
