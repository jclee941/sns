import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { PhotoPublishOptions } from "../../../src/engagement/browser-photo";
import type { PhotoDispatch } from "../../../src/engagement/photo-dispatch";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const NOW = 1_793_491_200_000;
export const OWNER = { webId: "16500000001", username: "photo_test" };
export const POST_ID = "18000000000000001";
export const PERMALINK = `https://www.threads.com/@${OWNER.username}/post/TestPhoto`;
export const IMAGE_URL = "https://scontent.cdninstagram.com/fixture/photo.jpg";
export const CAPTION = "Selected private photo & caption";
export const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

function chunk(type: string, bytes: Buffer): Buffer {
  const data = Buffer.concat([Buffer.from(type), bytes]);
  let crc = -1;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  checksum.writeUInt32BE((crc ^ -1) >>> 0);
  return Buffer.concat([length, data, checksum]);
}
const header = Buffer.alloc(13);
header.writeUInt32BE(2, 0);
header.writeUInt32BE(3, 4);
header[8] = 8;
header[9] = 2;
export const PNG = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
  chunk("IDAT", deflateSync(Buffer.from([
    0, 255, 0, 0, 0, 255, 0,
    0, 0, 0, 255, 255, 255, 255,
    0, 128, 128, 128, 0, 0, 0,
  ]))),
  chunk("IEND", Buffer.alloc(0)),
]);

export function media() {
  return {
    id: "XDTMediaDict:5483038188669800", fbid: POST_ID, pk: "5483038188669800", code: "TestPhoto", media_type: 1,
    taken_at: NOW / 1000, carousel_media: null,
    user: { id: OWNER.webId, pk: OWNER.webId, username: OWNER.username },
    caption: { text: CAPTION }, has_liked: false,
    image_versions2: { candidates: [{ url: IMAGE_URL, width: 2, height: 3 }] },
    text_post_app_info: {
      is_reply: false, reply_to_author: null, can_reply: true, has_viewer_replied: false,
      share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null, is_reposted_by_viewer: false },
    },
  };
}

export function html(posts: readonly unknown[] = [], viewer = OWNER): string {
  return `<script type="application/json">${JSON.stringify([
    ["BarcelonaSharedData", [], { viewer: { id: viewer.webId, username: viewer.username } }],
    ["CurrentUserInitialData", [], { USER_ID: "100000000000001" }],
    ["RelayAPIConfigDefaults", [], { actorID: "100000000000002" }],
    ["DTSGInitialData", [], { token: "synthetic-dtsg" }],
    ["LSD", [], { token: "synthetic-lsd" }],
    ["InstagramSecurityConfig", [], { csrf_token: "synthetic-html-csrf" }],
    ["SprinkleConfig", [], { param_name: "jazoest", should_randomize: false, version: 2 }],
    ["SiteData", [], { client_revision: 100, haste_session: "test", hsi: "100", pr: 1, comet_env: 7 }],
    { posts },
  ])}</script>`;
}

type Step = "profile" | "viewer" | "upload" | "configure" | "canonical";
export type Wire = {
  readonly steps: Step[];
  readonly requests: Request[];
  readonly uploads: Uint8Array[];
  readonly forms: URLSearchParams[];
  readonly dispatches: PhotoDispatch[];
  readonly uploadIds: string[];
  intercept?: (step: Step, request: Request) => Promise<Response | undefined>;
  canonical: () => readonly unknown[];
  viewer: typeof OWNER;
  afterDispatch?: (dispatch: PhotoDispatch) => Promise<void>;
};

export async function world(bytes: Uint8Array = PNG) {
  const root = await createTempDir("api-photo-"), imagePath = join(root, "private.png");
  const sessionPath = join(root, "session.json");
  await writeFile(imagePath, bytes, { mode: 0o600 });
  await writeFile(sessionPath, JSON.stringify({
    version: 1, account: OWNER, capturedAt: NOW - 1000, expiresAt: NOW + 3_600_000,
    cookie: `sessionid=synthetic-session; csrftoken=synthetic-cookie-csrf; ds_user_id=${OWNER.webId}`,
  }), { mode: 0o600 });
  await chmod(sessionPath, 0o600);
  const wire: Wire = {
    steps: [], requests: [], uploads: [], forms: [], dispatches: [], uploadIds: [],
    canonical: () => [media()], viewer: OWNER,
  };
  const options: PhotoPublishOptions = {
    cdpUrl: "invalid://must-never-use-cdp", username: OWNER.username, browserUserId: OWNER.webId,
    caption: CAPTION, imagePath, imageSha256: hash(bytes),
    onDispatch: async dispatch => { wire.dispatches.push(dispatch); await wire.afterDispatch?.(dispatch); },
  };
  const settings = {
    sessionPath, now: () => NOW,
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.origin !== "https://www.threads.com") throw new Error("Unexpected request origin");
      const graphName = request.method === "POST" && url.pathname === "/api/graphql"
        ? new URLSearchParams(await request.clone().text()).get("fb_api_req_friendly_name") : null;
      const step: Step = request.method === "GET" && url.pathname === `/@${OWNER.username}` ? "profile" :
        graphName === "BarcelonaActivityFeedPageViewerQuery" ? "viewer" :
        request.method === "POST" && /^\/rupload_igphoto\/fb_uploader_\d+$/.test(url.pathname) ? "upload" :
        request.method === "POST" && url.pathname === "/api/v1/media/configure_text_post_app_feed/" ? "configure" :
        graphName === "BarcelonaPostPageTargetQuery" ? "canonical" :
        request.method === "GET" && url.pathname === new URL(PERMALINK).pathname ? "canonical" :
        (() => { throw new Error(`Unexpected request ${request.method} ${url.pathname}`); })();
      wire.steps.push(step);
      wire.requests.push(request.clone());
      if (step === "upload") {
        wire.uploads.push(new Uint8Array(await request.clone().arrayBuffer()));
        wire.uploadIds.push(url.pathname.slice("/rupload_igphoto/fb_uploader_".length));
      }
      if (step === "configure") wire.forms.push(new URLSearchParams(await request.clone().text()));
      const intercepted = await wire.intercept?.(step, request);
      if (intercepted) return intercepted;
      switch (step) {
        case "profile": return new Response(html([], wire.viewer));
        case "viewer": return Response.json({ data: { viewer: { user: { id: wire.viewer.webId } } } });
        case "upload": return Response.json({ status: "ok", upload_id: wire.uploadIds[wire.uploadIds.length - 1] });
        case "configure": return Response.json({ status: "ok", media: media() });
        case "canonical": {
          const posts = wire.canonical();
          return Response.json({ data: { viewer: { user: { id: wire.viewer.webId } },
            media: posts.length === 1 ? posts[0] : posts } });
        }
      }
    },
  };
  return { root, options, settings, wire, cleanup: () => removeTempDir(root) };
}

export function gate<T>() {
  return Promise.withResolvers<T>();
}
