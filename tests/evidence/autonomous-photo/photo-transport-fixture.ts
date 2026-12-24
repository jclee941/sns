import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PhotoPage, PhotoPublishOptions, PhotoSdk } from "../../../src/engagement/browser-photo";
import type { PhotoDispatch } from "../../../src/engagement/photo-dispatch";
import { resolveBrowserTestLoader } from "../shared/browser-loader";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const NOW = Date.UTC(2026, 9, 26, 0, 0, 0);
const CAPTION = "A quiet corner and a good book.";
// A CRC-correct 2x2 RGBA PNG. Never used as a production artifact.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4nGP4z8DwHwwZGP6DAQBJyAn3FGMynQAAAABJRU5ErkJggg==", "base64");
type Connection = Awaited<ReturnType<PhotoSdk["connect"]>> & {
  close(): Promise<void>;
  attachPage(id: string): Promise<PhotoPage>;
};
type Routes = {
  route(match: string, handler: (route: {
    readonly request: { readonly url: string; readonly method: string };
    fulfill(options: { readonly status?: number; readonly contentType: string; readonly body: string }): Promise<void>;
    abort(): Promise<void>;
  }) => Promise<void>): Promise<void>;
  dispose(): Promise<void>;
};
type FixtureSdk = PhotoSdk & {
  connectPipe(options: { readonly browserPath: string; readonly browserArgs: readonly string[]; readonly storageRoot: string }): Promise<Connection>;
  createRoutes(page: PhotoPage): Routes;
};
export type Fixture = Awaited<ReturnType<typeof createFixture>>;
let suiteRoot: string, browser: Connection, sdk: FixtureSdk;
export async function startFixtureBrowser(): Promise<void> {
  suiteRoot = await createTempDir("photo-transport-suite-");
  const loaderPath = resolveBrowserTestLoader();
  const loader: { loadOmowright(): Promise<{ readonly omowright: FixtureSdk }> } =
    await import(loaderPath);
  sdk = (await loader.loadOmowright()).omowright;
  browser = await sdk.connectPipe({ browserPath: "/usr/bin/google-chrome",
    browserArgs: ["--headless", "--no-sandbox", "--no-first-run", "--disable-background-networking",
      "--disable-component-update", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
      `--user-data-dir=${join(suiteRoot, "profile")}`, `--disk-cache-dir=${join(suiteRoot, "cache")}`],
    storageRoot: join(suiteRoot, "storage") });
}
export async function stopFixtureBrowser(): Promise<void> {
  try { await browser?.close(); }
  finally { if (suiteRoot) await removeTempDir(suiteRoot); }
}
export async function createFixture(configurePath = "/api/v1/media/configure/") {
  const directory = await mkdtemp(join(suiteRoot, "data-")), imagePath = join(directory, "fixture.png");
  await writeFile(imagePath, PNG);
  const options: PhotoPublishOptions = { username: "demo_acct", browserUserId: "7001", caption: CAPTION,
    imagePath, imageSha256: createHash("sha256").update(PNG).digest("hex"), cdpUrl: "http://fixture.invalid:9223",
    onDispatch: async dispatch => { state.dispatch = dispatch; } };
  const state: { posts: number; opened: number; closed: number; disposed: number; connectionClosed: number;
    owner: string; webId: string; mediaType: number; configureBody?: unknown; dispatch?: PhotoDispatch;
    observedReady: boolean; published: boolean; page: PhotoPage | null } =
    { posts: 0, opened: 0, closed: 0, disposed: 0, connectionClosed: 0, owner: options.username,
      webId: options.browserUserId, mediaType: 1, observedReady: false, published: false, page: null };
  const receiptPost = () => ({
    fbid: "8001", code: "fixturePhoto", media_type: state.mediaType, carousel_media: null,
    user: { username: state.owner, pk: state.webId }, caption: { text: CAPTION }, taken_at: NOW / 1000,
    image_versions2: { candidates: [{ url: "https://fixture.invalid/photo.png", width: 1, height: 1 }] },
    text_post_app_info: { is_reply: false, reply_to_author: null,
      share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null } },
  });
  const html = () => `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <nav><a href="/@${state.owner}"><svg aria-label="Profile"></svg>Profile</a><button id="new">New thread</button></nav>
    <main><h1>Owned synthetic fixture</h1></main>
    <script type="application/json">${JSON.stringify({ user: { username: state.owner, pk: state.webId },
      post: state.published ? receiptPost() : null })}</script>
    <script>
      Date.now = () => ${NOW};
      document.querySelector("#new").onclick = () => {
        const dialog = document.createElement("section");
        dialog.setAttribute("role", "dialog");
        dialog.innerHTML = '<h2>New thread</h2><div contenteditable="true" role="textbox"></div><input type="file" accept="image/png,image/jpeg"><div id="previews"></div><button id="post" disabled>Post</button>';
        document.body.append(dialog);
        let uploaded = null;
        dialog.querySelector("input").onchange = event => {
          uploaded = event.target.files[0];
          const image = document.createElement("img");
          image.width = 64; image.height = 64;
          image.onload = () => { dialog.querySelector("#post").disabled = false; };
          image.src = URL.createObjectURL(uploaded);
          dialog.querySelector("#previews").append(image);
        };
        dialog.querySelector("#post").onclick = async () => {
          const img = dialog.querySelector("img");
          const ready = img?.complete && img.naturalWidth > 0 && uploaded instanceof File && uploaded.size > 0;
          await fetch(${JSON.stringify(configurePath)} + "?ready=" + Boolean(ready), { method: "POST" });
          dialog.remove();
        };
      };
    </script></body></html>`;
  const routes = new Map<string, Routes>();
  const transport: PhotoSdk = {
    connect: async () => ({ cdp: { async close() { state.connectionClosed++; } } }),
    createNetworkSnoop: (page, snoopOptions) => sdk.createNetworkSnoop(page, snoopOptions),
    createAgentTabs() {
      const connection = { cdp: browser.cdp, attachPage: (id: string) => browser.attachPage(id) };
      const tabs = sdk.createAgentTabs(connection);
      return {
        async create(url) {
          const owned = await tabs.create(url);
          state.page = owned.page; state.opened++;
          const route = sdk.createRoutes(owned.page);
          await route.route("*", async request => {
            const url = new URL(request.request.url);
            if (url.origin !== "https://www.threads.com") { await request.abort(); return; }
            if (request.request.method === "POST" && url.pathname === configurePath) {
              state.posts++; state.published = true; state.observedReady = url.searchParams.get("ready") === "true";
              await request.fulfill({ contentType: "application/json", body: JSON.stringify(state.configureBody ?? { status: "ok", media: receiptPost() }) }); return;
            }
            if (request.request.method === "GET" && url.pathname.startsWith("/@")) {
              await request.fulfill({ contentType: "text/html; charset=utf-8", body: html() }); return;
            }
            await request.abort();
          });
          routes.set(owned.targetId, route);
          return owned;
        },
        async close(id) {
          try { await routes.get(id)?.dispose(); } finally { await tabs.close(id); state.closed++; routes.delete(id); }
        },
        async dispose(disposeOptions) { await tabs.dispose(disposeOptions); state.disposed++; },
      };
    },
  };
  return { options, state, transport };
}
