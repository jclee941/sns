import { isAbsolute } from "node:path";

export const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const DEPENDENT_NOUN_BOUND = /(?<=[\p{L}\d])\s+(?=(?:수|것|측|등|점|바|데|줄|중|내|외|간|명|개|곳|번|차|위|배|건|세)(?:은|는|이|가|을|를|의|에|에서|으로|로|과|와|도|만|인|이라|이며|이고)?(?=$|[\s.!?,]))/gu;
const DETERMINER_BOUND = /(^|\s)(첫|새|헌|온|전|현|각|매|한|두|세|네|몇)\s+(?=[\p{L}\d])/gu;

export function bindKoreanDependentNouns(escapedHtml: string): string {
  return escapedHtml
    .replace(DETERMINER_BOUND, "$1$2&#160;")
    .replace(DEPENDENT_NOUN_BOUND, "&#160;");
}

export const CARD_FIT_SCALES = [1, 0.95, 0.9, 0.85] as const;
export const DEFAULT_CARD_FONT_PATH = "/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf";

class CompositorError extends Error {
  constructor(readonly reason: string) { super(reason); }
}

/** Resolves a matching Bold face alongside the Regular font when present (`Foo.ttf` -> `FooBold.ttf`), else reuses `fallback`. */
export async function resolveBoldFontBytes(fontPath: string, fallback: Uint8Array): Promise<Uint8Array> {
  if (!/\.(?:ttf|otf)$/iu.test(fontPath) || /bold\.(?:ttf|otf)$/iu.test(fontPath)) return fallback;
  const dot = fontPath.lastIndexOf(".");
  const boldPath = `${fontPath.slice(0, dot)}Bold${fontPath.slice(dot)}`;
  try {
    const bytes = await Bun.file(boldPath).bytes();
    return bytes.length >= 1024 ? bytes : fallback;
  } catch {
    return fallback;
  }
}

async function readFontBytes(path: string, kind: "sans" | "serif"): Promise<Uint8Array> {
  if (!isAbsolute(path)) throw new CompositorError(`card_${kind}_font_path_required`);
  let bytes: Uint8Array;
  try { bytes = await Bun.file(path).bytes(); }
  catch (error) { if (error instanceof Error) throw new CompositorError(`card_${kind}_font_missing`); throw error; }
  if (bytes.length < 1024) throw new CompositorError(`card_${kind}_font_invalid`);
  return bytes;
}

export async function composeSlides<T>(input: {
  readonly fontPath: string;
  readonly serifFontPath?: string;
  readonly pages: readonly (readonly string[])[];
  readonly backgrounds: readonly (Uint8Array | null)[];
  readonly width: number;
  readonly height: number;
}, render: (view: Bun.WebView, load: (index: number, step: number) => Promise<void>) => Promise<T>): Promise<T> {
  const { fontPath, serifFontPath, pages, backgrounds, width, height } = input;
  const sans = await readFontBytes(fontPath, "sans");
  const serif = serifFontPath === undefined ? null : await readFontBytes(serifFontPath, "serif");
  const bold = await resolveBoldFontBytes(fontPath, sans);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/sans.ttf") return new Response(new Uint8Array(sans), { headers: { "content-type": "font/ttf" } });
    if (path === "/sans-bold.ttf") return new Response(new Uint8Array(bold), { headers: { "content-type": "font/ttf" } });
    if (path === "/serif.ttf" && serif !== null) return new Response(new Uint8Array(serif), { headers: { "content-type": "font/ttf" } });
    const photo = /^\/background\/(\d+)\.png$/u.exec(path);
    const background = backgrounds[Number(photo?.[1])];
    if (background) return new Response(new Uint8Array(background), { headers: { "content-type": "image/png" } });
    const slide = /^\/slide\/(\d+)\/(\d+)$/u.exec(path);
    const html = pages[Number(slide?.[2])]?.[Number(slide?.[1])];
    return html === undefined ? new Response(null, { status: 404 })
      : new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  } });
  try {
    await using view = new Bun.WebView({ backend: { type: "chrome", url: false, argv: ["--no-sandbox", "--disable-dev-shm-usage"] },
      dataStore: "ephemeral", width, height });
    await view.navigate("about:blank");
    await view.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    return await render(view, async (index, step) => {
      await view.navigate(`${server.url.origin}/slide/${index}/${step}`);
      const fonts = await view.evaluate(`(async () => {
        try {
          const requests = [
            document.fonts.load('400 40px CardSans', '한글'),
            ...([...document.fonts].some(face => face.weight === '700') ? [document.fonts.load('700 40px CardSans', '한글')] : []),
            ...(${serif !== null ? "[document.fonts.load('400 80px CardSerif', '한글')]" : "[]"}),
          ];
          const loaded = await Promise.all(requests);
          await document.fonts.ready;
          return loaded.every(faces => faces.length === 1 && faces[0].status === 'loaded');
        } catch { return false; }
      })()`);
      if (fonts !== true) throw new CompositorError("card_font_decode_failed");
    });
  } finally { await server.stop(true); }
}
