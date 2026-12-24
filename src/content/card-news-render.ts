import { bindKoreanDependentNouns, CARD_FIT_SCALES, composeSlides, escapeHtml as escape } from "./compositor";
export { CARD_FIT_SCALES } from "./compositor";
import { PERSONAS } from "../config/personas";
import type { CardCopy } from "./card-news";
import type { TrendCategory } from "./card-news-trends";
import { kstDay } from "../config/kst";
import { EMOJI } from "./emoji";

export const CARD_WIDTH = 1080, CARD_HEIGHT = 1350;
export const DEFAULT_CARD_SERIF_FONT = "/usr/share/fonts/truetype/nanum/NanumMyeongjo.ttf";
export type CardSlideVariant = "cover" | "figure-led" | "photo-led" | "text-led" | "closing";
export interface CardRenderOptions {
  /** Accepted for caller compatibility; news cards are sans only and never load a serif face. */
  readonly serifFontPath?: string;
  readonly category?: TrendCategory;
  readonly editionDate?: string;
  readonly accountHandle?: string;
  readonly attribution?: string;
}
const CATEGORIES: Record<TrendCategory, string> = {
  entertainment: "연예·문화", sports: "스포츠", culture: "문화", lifestyle: "라이프", food: "푸드",
  "consumer-tech": "테크", politics: "정치", society: "사회", health: "건강", finance: "경제", general: "뉴스",
};
const ACTS: readonly string[] = ["기", "승", "전", "결"];
/** One calm palette shared with the Coupang deal cards (deal-card.ts tokens); accent-ink is the only accent used for text. */
// name stays "forest": card-news.ts keys the photo-grade mood on it, and calm green is what this accent is.
const PALETTE = {
  name: "forest", paper: "#faf7f2", ink: "#22251f", muted: "#4d4f48",
  accent: "#3c7a5a", accentInk: "#2d6347", accentTint: "#e5efe8",
} as const;
export const CARD_PALETTES = [PALETTE] as const;
type CardPalette = (typeof CARD_PALETTES)[number];
const rgb = (color: string): number[] => {
  if (!/^#[0-9a-f]{6}$/iu.test(color)) throw new Error("card_color_invalid");
  return [1, 3, 5].map(at => Number.parseInt(color.slice(at, at + 2), 16));
};
/** WCAG relative luminance and contrast ratio, including the sRGB transfer function. */
export function cardContrast(foreground: string, background: string): number {
  const luminance = (color: string) => {
    const channels = rgb(color).map(value => value / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
  };
  const a = luminance(foreground), b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
export function cardPalette(_topic: string): CardPalette {
  const palette = PALETTE;
  if (cardContrast(palette.muted, palette.paper) < 7 ||
    [palette.ink, palette.accentInk].some(color => cardContrast(color, palette.paper) < 4.5) ||
    [palette.ink, palette.accentInk].some(color => cardContrast(color, palette.accentTint) < 4.5)) throw new Error("card_contrast_invalid");
  return palette;
}
export const cardAccent = (topic: string): string => cardPalette(topic).accent;
export const cardEditionDate = (date: Date): string =>
  kstDay(date.getTime()).replaceAll("-", ".");
// A won amount written across units ("4억 4610만원") is one figure: its last unit alone would read as another price.
// Official texts space the unit ("330만 원"); the figure keeps it either way.
const FIGURE_PATTERN = /(?<![\p{L}\d.])(?:\d+(?:,\d{3})*[조억](?:\s*\d+(?:,\d{3})*[억만])*(?:\s*\d+(?:,\d{3})*)?\s*원|(?:\d+(?:,\d{3})*(?:\.\d+)?)(?:\s*(?:%|㎡|퍼센트|억\s*원|만\s*원|조\s*원|천만\s*원|백만\s*원|원|달러|만\s*명|천\s*명|백\s*명|억\s*명|명|개국|개사|곳|개|회|배|건|위|차|세|년|개월|월|일|시간|시|분|초|km|kg|m|점|세트|강|호))?)(?=$|[^\p{L}\d]|(?:은|는|이|가|을|를|의|에|에서|에게|로|으로|와|과|도|만|부터|까지|처럼|보다|마다|씩|이나|나|이란|란|이라|라|이며|며|이고|고|인|한|할|해|해서|했다|했어요|돼|됐다|됐어요|그쳤어요|넘었어요|달했어요|기록했어요|나타났어요|집계됐어요|추산돼요)(?=$|[^\p{L}\d]))/gu;

/** Pulls the first grounded figure verbatim from a body slide's own text; never invents or reformats numbers. */
export function extractSlideFigure(slide: CardCopy["slides"][number]): string | null {
  if (slide.role !== "tip") return null;
  for (const source of [slide.highlight, slide.title, slide.body]) {
    if (!source) continue;
    for (const match of source.matchAll(FIGURE_PATTERN)) {
      const value = match[0].trim();
      if (value.length >= 2 && value.length <= 14 && (slide.title.includes(value) || slide.body.includes(value))) return value;
    }
  }
  return null;
}

/** Deterministic editorial rhythm across inner slides: figure-led when grounded numeral exists, alternating photo-led and text-led. */
export function selectSlideVariant(copy: CardCopy, index: number): CardSlideVariant {
  const slide = copy.slides[index];
  if (slide === undefined) throw new Error("card_slide_missing");
  if (slide.role === "cover") return "cover";
  if (slide.role === "closing") return "closing";
  if (copy.deal) return "photo-led";
  const previous = index > 1 ? selectSlideVariant(copy, index - 1) : null;
  if (extractSlideFigure(slide) !== null && previous !== "figure-led") return "figure-led";
  const longCopy = [...slide.body].length >= 44 || [...slide.title].length >= 16;
  if (previous === "photo-led") return "text-led";
  if (previous === "text-led") return "photo-led";
  return slide.act === "전" || longCopy ? "text-led" : "photo-led";
}

function preventTrailingOrphan(html: string, maxTail = 9): string {
  const markStart = html.indexOf("<mark>"), markEnd = html.indexOf("</mark>");
  const space = html.lastIndexOf(" ");
  if (space < 0 || (markStart >= 0 && space > markStart && space < markEnd)) return html;
  if (markEnd >= 0 && space > markEnd && !html.slice(markEnd, space).includes(" ") &&
    [...html.slice(markStart).replace(/<\/?mark>/gu, "").replace(/&#160;/gu, " ")].length > 21) return html;
  const tail = html.slice(space + 1).replace(/<\/?mark>/gu, "");
  return [...tail].length <= maxTail ? `${html.slice(0, space)}&#160;${html.slice(space + 1)}` : html;
}
function emphasizeInlineFigures(html: string, allowInsideMark = false): string {
  const pattern = allowInsideMark ? /(<\/?mark>|&#\d+;)/gu : /(<mark>[\s\S]*?<\/mark>|&#\d+;)/gu;
  return html.split(pattern).map(segment => {
    if (segment.startsWith("<") || segment.startsWith("&#")) return segment;
    return segment.replace(FIGURE_PATTERN, match => {
      const value = match.trim();
      if (value.length < 2 || value.length > 14) return match;
      const leading = match.slice(0, match.indexOf(value));
      const trailing = match.slice(leading.length + value.length);
      return `${leading}<span class="figure-inline">${value}</span>${trailing}`;
    });
  }).join("");
}
function formatCoverTitle(text: string, phrase: string): string {
  return emphasizeInlineFigures(highlighted(text, phrase, false), true);
}
function balanceTitleTokens(text: string): string {
  const tokens = text.split(" ");
  if (tokens.length < 4 || [...text].length < 15)
    return emphasizeInlineFigures(preventTrailingOrphan(bindKoreanDependentNouns(escape(text)), 6));
  const bound = tokens.map((token, idx) => {
    const escaped = escape(token);
    if (idx === tokens.length - 2 && [...tokens[idx + 1]!].length <= 6) return `${escaped}&#160;`;
    if ([...token].length === 1 && idx === 0) return `${escaped}&#160;`;
    if ([...tokens[idx + 1] ?? ""].length === 1 && idx >= 0) return `${escaped}&#160;`;
    return idx < tokens.length - 1 ? `${escaped} ` : escaped;
  });
  return emphasizeInlineFigures(bound.join(""));
}
function balancePrefixBeforeMark(prefixHtml: string, phraseLength: number): string {
  if (phraseLength < 6 || [...prefixHtml.replace(/&#160;/gu, " ")].length < 22) return prefixHtml;
  const parts = prefixHtml.trimEnd().split(" ");
  if (parts.length < 6) return prefixHtml;
  const tailTokens = parts.slice(-3);
  if ([...tailTokens.join("")].length > 14) return prefixHtml;
  const trailingSpace = prefixHtml.endsWith(" ") ? " " : "";
  return [...parts.slice(0, -3), tailTokens.join("&#160;")].join(" ") + trailingSpace;
}
function highlighted(text: string, phrase: string, bindTail = false): string {
  const index = text.indexOf(phrase);
  if (!phrase || index < 0 || /[\n#<>]/u.test(phrase)) throw new Error("card_highlight_invalid");
  const prefix = balancePrefixBeforeMark(bindKoreanDependentNouns(escape(text.slice(0, index))), [...phrase].length);
  const suffix = bindKoreanDependentNouns(escape(text.slice(index + phrase.length)));
  const marked = prefix + `<mark>${escape(phrase)}</mark>` + suffix;
  return bindTail ? preventTrailingOrphan(marked) : marked;
}

/**
 * Bounded deterministic type fit: every copy font steps down together, at most to 85% of the design size.
 * Threads shows the card about 390px wide (36%), so no text node is ever below MIN_CARD_FONT; nothing is ever truncated.
 */
export const MIN_CARD_FONT = 34;
export type CardCopyField = "title" | "body" | "subtitle" | "cta";
export interface CardLayoutOverflow {
  readonly index: number; readonly field: CardCopyField; readonly measures: string;
}

/** All copy is escaped; font and image URLs are private compositor routes, never remote assets. */
export function cardHtml(copy: CardCopy, index: number, background: string | null, font: string, options: CardRenderOptions = {},
  scale: number = CARD_FIT_SCALES[0]): string {
  if (!(CARD_FIT_SCALES as readonly number[]).includes(scale)) throw new Error("card_fit_scale_invalid");
  const px = (size: number) => `${Math.max(MIN_CARD_FONT, Number((size * scale).toFixed(2)))}px`;
  const slide = copy.slides[index];
  if (slide === undefined || !ACTS.includes(slide.act)) throw new Error("card_slide_missing");
  const variant = selectSlideVariant(copy, index);
  const cover = variant === "cover", closing = variant === "closing", palette = cardPalette(copy.topic);
  const attribution = closing && !copy.deal ? options.attribution : undefined;
  const category = options.category ?? (copy.mode === "hot" ? "general" : "lifestyle");
  const date = options.editionDate ?? cardEditionDate(new Date());
  const handle = (options.accountHandle ?? PERSONAS.eunji.username).replace(/^@/u, "").toLowerCase();
  const parsedDate = Date.parse(date.replaceAll(".", "-") + "T00:00:00Z");
  if (!Object.hasOwn(CATEGORIES, category) || !/^[a-z0-9._]{1,30}$/u.test(handle) ||
    !/^\d{4}\.\d{2}\.\d{2}$/u.test(date) || !Number.isFinite(parsedDate) ||
    new Date(parsedDate).toISOString().slice(0, 10).replaceAll("-", ".") !== date) throw new Error("card_metadata_invalid");
  const visible = [slide.title, slide.body, slide.subtitle ?? "", slide.cta ?? ""];
  if (visible.some(text => text.includes("#"))) throw new Error("card_hashtag");
  if (visible.some(text => EMOJI.test(text))) throw new Error("card_slide_emoji");
  const title = cover
    ? formatCoverTitle(slide.title, slide.highlight)
    : closing
      ? emphasizeInlineFigures(highlighted(slide.title, slide.highlight, true))
      : balanceTitleTokens(slide.title);
  const body = slide.role === "tip" ? emphasizeInlineFigures(highlighted(slide.body, slide.highlight, true)) : "";
  const dek = slide.subtitle ? emphasizeInlineFigures(preventTrailingOrphan(bindKoreanDependentNouns(escape(slide.subtitle)), 6)) : "";
  const cta = slide.cta ? preventTrailingOrphan(bindKoreanDependentNouns(escape(slide.cta)), 6) : "";
  const ink = rgb(palette.ink).join(",");
  const pageNumber = String(index + 1).padStart(2, "0"), pageTotal = String(copy.slides.length).padStart(2, "0");
  const photo = background === null ? `<div class="photo photoless" aria-hidden="true"></div>` : `<div class="photo"><img alt="" src="${background}"></div>`;
  const heroFigure = variant === "figure-led" && !copy.deal ? extractSlideFigure(slide) : null;
  const price = slide.dealPrice;
  const progress = copy.deal ? "" : `<div class="progress" aria-hidden="true">${copy.slides.map((_, at) => `<i${at <= index ? ' class="on"' : ""}></i>`).join("")}</div>`;
  const innerCopy = copy.deal
    ? `${photo}<section class="copy"><h1>${title}</h1>${price ? `<p class="deal-price">${price.original === undefined || price.discount === undefined ? `<strong>${price.sale}원</strong>` : `<s>${price.original}원</s> → <strong>${price.sale}원</strong><br>쿠팡 할인 ${price.discount}%`}</p>` : ""}<p class="body">${body}</p></section>`
    : `${photo}<section class="copy">${heroFigure === null ? "" : `<div class="hero-stat" aria-hidden="true">${escape(heroFigure)}</div>`}<h1>${title}</h1><p class="body">${body}</p></section>`;
  return `<!doctype html><html lang="ko"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; font-src 'self'; style-src 'unsafe-inline'">
<style>
@font-face{font-family:CardSans;src:url("${font}");font-weight:400;font-style:normal;font-display:block}
@font-face{font-family:CardSans;src:url("/sans-bold.ttf");font-weight:700;font-style:normal;font-display:block}
*{box-sizing:border-box}html,body{margin:0;width:1080px;height:1350px;overflow:hidden}
body{--paper:${palette.paper};--ink:${palette.ink};--muted:${palette.muted};--accent:${palette.accent};--accent-ink:${palette.accentInk};--accent-tint:${palette.accentTint};--accent-hi:#b8f0cf;--mark-dark:rgba(78,168,120,.85);--track:#d8d4c9;--quiet:#6b6d65;
--page-top:56px;--page-x:96px;--page-bottom:58px;--bar-h:52px;
--space-1:8px;--space-2:20px;--space-3:24px;--space-4:40px;--radius-lg:36px;
--shadow-card:0 20px 40px -28px rgba(${ink},.3);
--font-small:${MIN_CARD_FONT}px;--font-note:${MIN_CARD_FONT}px;
--font-dek:${px(46)};--font-body:${px(46)};--font-cta:${px(46)};--font-h1:${px(68)};--font-h1-cover:${px(104)};--font-hero:${px(96)};
background:var(--paper);color:var(--ink);font-family:CardSans,sans-serif;font-weight:400;font-synthesis:none;
text-rendering:optimizeLegibility;-webkit-font-smoothing:antialiased}
.page,footer{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));column-gap:var(--space-2)}
.page{position:absolute;inset:0;padding:var(--page-top) var(--page-x) var(--page-bottom);grid-template-rows:var(--bar-h) minmax(0,1fr) var(--bar-h)}
.topbar{grid-column:1/-1;grid-row:1;display:flex;justify-content:space-between;align-items:center;font-size:var(--font-small);line-height:1.35;color:var(--muted)}
.category{display:inline-flex;align-items:center;padding:0 22px;line-height:48px;border-radius:999px;background:var(--accent-tint);color:var(--accent-ink);font-weight:700;white-space:nowrap}
.date{white-space:nowrap;font-variant-numeric:tabular-nums}
.layout{grid-column:1/-1;grid-row:2;min-height:0;display:flex;flex-direction:column;justify-content:flex-start;gap:var(--space-4);padding:var(--space-2) 0 var(--space-3)}
.photo{position:relative;flex:1 1 0;min-height:0;max-height:860px;overflow:hidden;border-radius:var(--radius-lg);box-shadow:var(--shadow-card)}
img{display:block;width:100%;height:100%;object-fit:cover;object-position:center}
.photoless{background:var(--accent-tint);box-shadow:none}
.copy{flex:none;display:flex;flex-direction:column;gap:var(--space-2)}
h1{font-size:var(--font-h1);line-height:1.28;letter-spacing:-1px;font-weight:700;
white-space:pre-line;word-break:keep-all;overflow-wrap:anywhere;text-wrap:balance;margin:0}
p{margin:0;font-weight:400;word-break:keep-all;overflow-wrap:anywhere;text-wrap:pretty}
.body{font-size:var(--font-body);line-height:1.45;letter-spacing:-.3px}
mark{color:var(--accent-ink);background:linear-gradient(180deg,transparent 60%,var(--accent-tint) 60%);font-weight:700;white-space:nowrap}
.figure-inline{color:var(--accent-ink);font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.6px;white-space:nowrap}
h1 .figure-inline{letter-spacing:-1px}
.cover h1{font-size:var(--font-h1-cover);line-height:1.14;letter-spacing:-3px}
.cue{align-self:flex-end;color:var(--accent-ink);font-weight:700;font-size:var(--font-small);line-height:1.35;margin-top:4px;white-space:nowrap}
.save{font-size:var(--font-small);line-height:1.4;color:var(--muted)}
.progress{position:absolute;left:var(--page-x);right:var(--page-x);bottom:30px;height:6px;display:flex;gap:6px}
.progress i{flex:1;border-radius:3px;background:var(--track)}
.progress i.on{background:var(--muted)}
.dek{font-size:var(--font-dek);line-height:1.4;letter-spacing:-.3px;color:var(--muted)}
.cta{font-size:var(--font-cta);line-height:1.38;letter-spacing:-.3px;color:var(--accent-ink);font-weight:700}
footer{grid-column:1/-1;grid-row:3;align-items:center;font-size:var(--font-small);line-height:1.35;color:var(--quiet)}
.wordmark{grid-column:1/5;white-space:nowrap}
.image-note{grid-column:5/10;font-size:var(--font-note);text-align:center;white-space:nowrap}
.folio{grid-column:10/-1;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
${copy.deal ? `
.inner .photo img{object-fit:contain;background:white}
.inner h1{font-size:44px;line-height:1.3}
.deal-price{font-size:42px;line-height:1.5}
.deal-price s{color:var(--muted);font-size:34px}
.inner .body{font-size:34px;line-height:1.5}
.closing .cta{font-size:34px}
.disclosure{font-size:34px;line-height:1.5}
` : `
/* Editorial news system: full-bleed dark-scrim slides + warm-paper text-led breakouts and hero figures. */
body{--font-small:34px;--font-note:34px;--font-dek:${px(48)};--font-body:${px(48)};--font-cta:${px(46)};--font-h1:${px(68)};--font-h1-cover:${px(106)};--font-hero:${px(96)};
--scrim:${ink};background:var(--ink);color:var(--paper)}
.page::before{content:"";position:absolute;inset:0;z-index:1;
background:linear-gradient(180deg,rgba(var(--scrim),.56) 0,rgba(var(--scrim),0) 16%,rgba(var(--scrim),0) 38%,rgba(var(--scrim),.88) 58%,rgba(var(--scrim),.96) 100%)}
.topbar,.copy,footer{position:relative;z-index:2}
.photo{position:absolute;inset:0;z-index:0;flex:none;min-height:0;max-height:none;border-radius:0;box-shadow:none}
.photoless{background:radial-gradient(circle at 78% 24%,rgba(184,240,207,.18) 0,rgba(184,240,207,0) 44%),radial-gradient(circle at 18% 42%,rgba(60,122,90,.3) 0,rgba(60,122,90,0) 52%),linear-gradient(160deg,var(--accent-ink),var(--ink))}
.photoless::before,.photoless::after{content:"";position:absolute;border-radius:50%;border:1.5px solid rgba(250,247,242,.12);pointer-events:none}
.photoless::before{width:640px;height:640px;top:-140px;right:-160px}
.photoless::after{width:460px;height:460px;top:120px;left:-140px;border-color:rgba(184,240,207,.16)}
.layout{justify-content:flex-end;gap:0;padding:0 0 var(--space-3)}
.body{line-height:1.48;color:rgba(250,247,242,.92)}
.dek{color:rgba(250,247,242,.9)}
h1{color:#ffffff}
.date,footer{color:rgba(250,247,242,.86)}
.category{background:rgba(45,99,71,.9);color:#f3faf6}
.cue,.figure-inline,.hero-stat,.closing .cta{color:var(--accent-hi)}
.hero-stat{font-size:var(--font-hero);font-weight:700;line-height:1.05;letter-spacing:-3px;font-variant-numeric:tabular-nums;white-space:nowrap}
.figure-led .copy{gap:16px}
.figure-led .page::before{background:linear-gradient(180deg,rgba(var(--scrim),.54) 0,rgba(var(--scrim),0) 15%,rgba(var(--scrim),.18) 32%,rgba(var(--scrim),.9) 52%,rgba(var(--scrim),.97) 100%)}
mark{color:#ffffff;padding:0 6px;border-radius:6px;background:linear-gradient(180deg,transparent 56%,var(--mark-dark) 56%)}
.cta-card{background:rgba(250,247,242,.11);border:1.5px solid rgba(184,240,207,.45);border-radius:24px;padding:22px 28px;margin-top:4px}
.closing .save{font-size:34px;color:rgba(250,247,242,.76);margin-top:4px}
.progress{z-index:2}
.progress i{background:rgba(${rgb(palette.paper).join(",")},.35)}
.progress i.on{background:var(--accent-hi)}
body.text-led{background:var(--paper);color:var(--ink)}
body.text-led .page::before{display:none}
body.text-led .layout{justify-content:flex-start;gap:32px;padding:16px 0 24px}
body.text-led .photo{position:relative;inset:auto;z-index:1;flex:1 1 0;min-height:420px;max-height:560px;border-radius:28px;box-shadow:var(--shadow-card)}
body.text-led .photoless{background:radial-gradient(circle at 82% 24%,rgba(60,122,90,.16) 0,rgba(60,122,90,0) 54%),radial-gradient(circle at 18% 82%,rgba(45,99,71,.12) 0,rgba(45,99,71,0) 50%),linear-gradient(160deg,var(--accent-tint),#d6e6dc)}
body.text-led .photoless::before{width:420px;height:420px;top:-120px;right:-90px;border-color:rgba(45,99,71,.16)}
body.text-led .photoless::after{width:300px;height:300px;top:auto;bottom:-110px;left:-70px;border-color:rgba(45,99,71,.12)}
body.text-led h1{color:var(--ink)}
body.text-led .body{color:var(--muted)}
body.text-led mark{color:var(--accent-ink);padding:0 4px;background:linear-gradient(180deg,transparent 58%,var(--accent-tint) 58%)}
body.text-led .figure-inline{color:var(--accent-ink)}
body.text-led .date,body.text-led footer{color:var(--muted)}
body.text-led .category{background:var(--accent-tint);color:var(--accent-ink)}
body.text-led .progress i{background:var(--track)}
body.text-led .progress i.on{background:var(--accent-ink)}
`}
${attribution ? ".closing .attribution{font-size:34px;line-height:1.2;color:var(--paper);white-space:nowrap}" : ""}</style><body class="${cover ? "cover" : closing ? "inner closing" : `inner ${variant}`}" data-variant="${variant}">
<main class="page">
<header class="topbar"><span class="category">${CATEGORIES[category]}</span><time class="date" datetime="${date.replaceAll(".", "-")}">${date}</time></header>
<div class="layout">${cover
    ? `${photo}<section class="copy"><h1>${title}</h1><p class="dek">${dek}</p>${copy.deal ? "" : `<span class="cue">넘겨보기 →</span>`}</section>`
    : closing
      ? `${photo}<section class="copy"><h1>${title}</h1>${copy.deal ? `<p class="cta">${cta}</p>` : `<div class="cta-card"><p class="cta">${cta}</p></div>`}${copy.deal ? "" : `<p class="save">저장해 두면 다시 보기 편해요</p>`}${attribution ? `<p class="attribution">${escape(attribution)}</p>` : ""}${copy.deal ? `<p class="disclosure">${escape(slide.body)}</p>` : ""}</section>`
      : innerCopy}</div>
<footer><span class="wordmark">@${escape(handle)}</span><span class="image-note">${copy.deal ? "쿠팡 상품 사진 · 광고" : background === null ? "편집 디자인" : "연출 이미지"}</span>
<span class="folio">${pageNumber} / ${pageTotal}</span></footer>${progress}
</main></body></html>`;
}


/** Neutral stand-in photo for pre-generation measurement; every photo box is sized by CSS aspect ratio, not pixels. */
const LAYOUT_PLACEHOLDER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

/** The actual font face must decode; every slide retains measured wrapping/overflow checks. */
/** A null background renders the slide on the designed photo-less panel; real photos must stay pairwise distinct. */
export async function renderCards(copy: CardCopy, backgrounds: readonly (Uint8Array | null)[], fontPath: string,
  options: CardRenderOptions = {}): Promise<readonly Uint8Array[]> {
  if (copy.slides.length < 5 || copy.slides.length > 6 || backgrounds.length !== copy.slides.length ||
    !copy.deal && new Set(backgrounds.flatMap(bytes => bytes === null ? [] : [new Bun.CryptoHasher("sha256").update(bytes).digest("hex")])).size !==
      backgrounds.filter(bytes => bytes !== null).length)
    throw new Error("card_backgrounds_invalid");
  const normalized = await Promise.all(backgrounds.map(bytes => bytes === null ? null : new Bun.Image(bytes).png().bytes()));
  const pass = await layoutPass(copy, normalized, fontPath, options, true);
  return pass.images;
}

/**
 * Measures the exact slide layout with the real fonts before any photo is requested. Returns one entry per slide that
 * still overflows at the smallest bounded fit step; an empty list means renderCards will fit every slide.
 */
export async function measureCardLayout(copy: CardCopy, fontPath: string,
  options: CardRenderOptions = {}): Promise<readonly CardLayoutOverflow[]> {
  if (copy.slides.length < 5 || copy.slides.length > 6) throw new Error("card_backgrounds_invalid");
  const pass = await layoutPass(copy, copy.slides.map(() => LAYOUT_PLACEHOLDER), fontPath, options, false);
  return pass.overflow;
}

async function layoutPass(copy: CardCopy, normalized: readonly (Uint8Array | null)[], fontPath: string, options: CardRenderOptions,
  capture: boolean): Promise<{ readonly images: readonly Uint8Array[]; readonly overflow: readonly CardLayoutOverflow[] }> {
  const edition = { ...options, editionDate: options.editionDate ?? cardEditionDate(new Date()) };
  const pages = CARD_FIT_SCALES.map(scale =>
    copy.slides.map((_, index) => cardHtml(copy, index, normalized[index] === null ? null : `/background/${index}.png`, "/sans.ttf", edition, scale)));
  return composeSlides({ fontPath, pages, backgrounds: normalized, width: CARD_WIDTH, height: CARD_HEIGHT }, async (view, load) => {
    const images: Uint8Array[] = [], overflow: CardLayoutOverflow[] = [];
    for (let index = 0; index < copy.slides.length; index++) {
     let fitted = false, failure: { field: CardCopyField; measures: string } | undefined;
     for (let step = 0; step < CARD_FIT_SCALES.length && !fitted; step++) {
      await load(index, step);
      const fits = await view.evaluate(`(async () => {
        await Promise.all([...document.images].map(image=>image.decode()));
        const title=document.querySelector('h1'),section=document.querySelector('.copy'),footer=document.querySelector('footer');
        const topbar=document.querySelector('.topbar'),photo=document.querySelector('.photo');
        const heroStat=document.querySelector('.hero-stat');
        const rect=element=>element.getBoundingClientRect();
        const lines=element=>rect(element).height/parseFloat(getComputedStyle(element).lineHeight);
        const cover=document.body.classList.contains('cover'),closing=document.body.classList.contains('closing');
        const variant=document.body.dataset.variant||'',deal=${JSON.stringify(Boolean(copy.deal))};
        const paragraphs=[...section.querySelectorAll('p')];
        const singleLine=[...document.querySelectorAll('.category,.date,.wordmark,.image-note,.folio,.cue')];
        const texts=[title,...paragraphs,...singleLine,...(heroStat?[heroStat]:[])];
        const heroStatOk=heroStat===null||(heroStat.scrollWidth<=heroStat.clientWidth+1&&lines(heroStat)<=1.05&&rect(title).top>=rect(heroStat).bottom);
        const photoGapOk=(!deal&&variant==='text-led')?(rect(photo).left>=95&&rect(photo).right<=985&&rect(photo).top>=rect(topbar).bottom+10&&rect(photo).height>=380&&rect(section).top>=rect(photo).bottom+24):(rect(photo).left<=.5&&rect(photo).right>=1079.5&&rect(photo).top<=.5&&rect(photo).bottom>=1349.5&&rect(section).top>=rect(topbar).bottom+(variant==='figure-led'?430:500));
        const titleOk=(cover?lines(title)>1.5&&lines(title)<=2.05:lines(title)<=(closing?1.05:2.05))&&title.scrollWidth<=title.clientWidth+1;
        const paragraphOk=p=>lines(p)<=(p.classList.contains('disclosure')?4.05:p.classList.contains('deal-price')?2.05:p.classList.contains('body')?3.05:p.classList.contains('dek')||p.classList.contains('cta')?2.05:1.05)&&p.scrollWidth<=p.clientWidth+1;
        const fits=titleOk&&heroStatOk&&paragraphs.every(paragraphOk)&&
          texts.every(p=>p.scrollWidth<=p.clientWidth+1)&&
          [...document.querySelectorAll('body *')].every(e=>![...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim())||parseFloat(getComputedStyle(e).fontSize)>=33.99)&&
          texts.every(p=>rect(p).left>=95&&rect(p).right<=985&&rect(p).top>=56&&rect(p).bottom<=1292)&&
          paragraphs.every(p=>rect(p).top>=rect(title).bottom)&&
          rect(section).bottom+24<=rect(footer).top+.5&&rect(footer).bottom<=1292&&
          singleLine.every(p=>lines(p)<=1.05)&&
          photoGapOk&&
          new Set(texts.map(p=>getComputedStyle(p).fontWeight)).size<=2;
        // Attribute a failure to the copy field the model controls: a wrapped field first, else the stack's tallest text.
        const wrapped=paragraphs.find(p=>!paragraphOk(p));
        const field=!titleOk?'title':wrapped?({body:'body',dek:'subtitle',cta:'cta',save:'cta',attribution:'cta'})[wrapped.className]:
          cover?'title':closing?'cta':'body';
        return JSON.stringify({fits,field});
      })()`);
      const verdict: unknown = JSON.parse(String(fits));
      if (typeof verdict !== "object" || verdict === null || !("fits" in verdict) || !("field" in verdict) ||
        typeof verdict.fits !== "boolean" || !["title", "body", "subtitle", "cta"].includes(String(verdict.field)))
        throw new Error("card_layout_measure_invalid");
      if (!verdict.fits) {
        const measures = await view.evaluate(`JSON.stringify([...document.querySelectorAll('h1,.copy,.photo,.body,.dek,.cta,footer')]
          .map(e=>({tag:e.tagName,kind:e.className,top:e.getBoundingClientRect().top,height:e.getBoundingClientRect().height,
          width:e.getBoundingClientRect().width,scroll:e.scrollWidth,line:getComputedStyle(e).lineHeight})))`);
        failure = { field: verdict.field as CardCopyField, measures: String(measures) };
        continue;
      }
      fitted = true;
      if (!capture) continue;
      const bytes = new Uint8Array(await (await view.screenshot()).arrayBuffer());
      const metadata = await new Bun.Image(bytes).metadata();
      if (metadata.width !== CARD_WIDTH || metadata.height !== CARD_HEIGHT) throw new Error("card_dimensions");
      images.push(bytes);
     }
     if (!fitted) {
       if (capture) throw new Error("card_layout_overflow:" + failure!.measures);
       overflow.push({ index, ...failure! });
     }
    }
    return { images, overflow };
  });
}
