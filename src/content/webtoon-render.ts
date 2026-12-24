import { CARD_FIT_SCALES, composeSlides, escapeHtml } from "./compositor";
import { WebtoonError } from "./webtoon";
import type { WebtoonPanel } from "./webtoon";
import { WEBTOON_PANEL_COUNT } from "./webtoon-policy";

const SIZE = 1080;
const DIALOGUE_BOTTOM = 378;

// Keep the lettering, including each speaker's tail, in the top 35% of the art.
function panelHtml(panel: WebtoonPanel, index: number, scale: number): string {
  const tail = '<svg class="tail" aria-hidden="true" viewBox="0 0 46 26"><path d="M16 1 Q15 12 3 23 Q25 20 42 1"/></svg>';
  // Allow Hangul syllable breaks on the final fit pass for unusually long unspaced words.
  const wordBreak = scale === CARD_FIT_SCALES.at(-1) ? "normal" : "keep-all";
  const lines = panel.dialogue.map(({ speaker, text }) =>
    `<div class="line ${speaker}"><p>${escapeHtml(text)}</p>${speaker === "caption" ? "" : tail}</div>`);
  return `<!doctype html><html lang="ko"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; font-src 'self'; style-src 'unsafe-inline'">
<style>
@font-face{font-family:CardSans;src:url("/sans.ttf");font-weight:400;font-display:block}
@font-face{font-family:CardSans;src:url("/sans-bold.ttf");font-weight:700;font-display:block}
:root{--ink:#372e32;--paper:#fff8e9;--mist:#edf5f1;--plum:#553d4a}
*{box-sizing:border-box}html,body{margin:0;width:${SIZE}px;height:${SIZE}px;overflow:hidden}
img{position:absolute;width:100%;height:100%;object-fit:cover}
main{position:absolute;top:30px;left:46px;right:46px;display:flex;flex-direction:column;align-items:flex-start;gap:12px;
  font:700 ${51 * scale}px/1.17 CardSans,sans-serif;font-synthesis:none;letter-spacing:-.025em}
.line{--fill:var(--paper);max-width:89%;color:var(--ink)}
p{margin:0;padding:12px 30px;background:var(--fill);border:3px solid var(--ink);border-radius:46px;
  text-align:center;word-break:${wordBreak};overflow-wrap:anywhere;text-wrap:balance}
.other{--fill:var(--mist);align-self:flex-end}
.tail{display:block;position:relative;width:46px;height:26px;margin:-4px 0 0 30px;
  fill:var(--fill);stroke:var(--ink);stroke-width:3;stroke-linejoin:round}
.other .tail{margin-left:auto;margin-right:30px;transform:scaleX(-1)}
.caption{margin-left:18px}
.caption p{padding:12px 22px;border:0;border-radius:2px;background:var(--plum);color:var(--paper);
  font-size:.9em;font-weight:400;line-height:1.25;text-align:left}
</style><body><img alt="" src="/background/${index}.png"><main>
${lines.join("")}
</main></body></html>`;
}

export async function renderWebtoonPanels(panels: readonly WebtoonPanel[], backgrounds: readonly Uint8Array[], fontPath: string):
  Promise<readonly Uint8Array[]> {
  if (panels.length !== WEBTOON_PANEL_COUNT || backgrounds.length !== panels.length) throw new WebtoonError("invalid_panels");
  const normalized = await Promise.all(backgrounds.map(bytes => new Bun.Image(bytes).png().bytes()));
  const pages = CARD_FIT_SCALES.map(scale => panels.map((panel, index) => panelHtml(panel, index, scale)));
  return composeSlides({ fontPath, pages, backgrounds: normalized, width: SIZE, height: SIZE }, async (view, load) => {
    const images: Uint8Array[] = [];
    for (const index of panels.keys()) {
      for (const step of CARD_FIT_SCALES.keys()) {
        await load(index, step);
        const fits = await view.evaluate(`(async () => {
          await document.images[0].decode();
          return [...document.querySelectorAll('p, .tail')].every(element => {
            const box = element.getBoundingClientRect();
            return box.left >= 0 && box.right <= ${SIZE} && box.top >= 0 && box.bottom <= ${DIALOGUE_BOTTOM};
          }) && [...document.querySelectorAll('p')].every(p => p.scrollWidth <= p.clientWidth);
        })()`);
        if (fits !== true) continue;
        const bytes = new Uint8Array(await (await view.screenshot()).arrayBuffer());
        const { width, height } = await new Bun.Image(bytes).metadata();
        if (width !== SIZE || height !== SIZE) throw new WebtoonError("invalid_render_dimensions");
        images.push(bytes);
        break;
      }
      if (images.length !== index + 1) throw new WebtoonError("dialogue_overflow");
    }
    return images;
  });
}
