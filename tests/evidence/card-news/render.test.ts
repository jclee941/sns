import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  CARD_PALETTES,
  cardContrast,
  cardEditionDate,
  cardHtml,
  extractSlideFigure,
  renderCards,
  selectSlideVariant,
} from "../../../src/content/card-news-render";
import type { CardCopy } from "../../../src/content/card-news";
import { FONT, syntheticBackground } from "./fixture";
import { NEWS_COPY as COPY, SIX_COPY } from "./trends-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const FIGURE_SIX_COPY: CardCopy = {
  mode: "hot",
  topic: "trend:퇴직연금적립부족",
  caption: "퇴직연금 적립 현황과 근로감독 소식을 정리해 봤어요.\n이번 점검에서 어떤 부분이 가장 눈여겨볼 점일까요?",
  slides: [
    { role: "cover", act: "기", title: "퇴직연금 적립 부족\n어떤 내용일까?", subtitle: "두산에너빌리티 적립률과 근로감독", body: "", highlight: "퇴직연금 적립" },
    { role: "tip", act: "승", title: "법정 기준 밑도는 퇴직연금 적립률",
      body: "두산에너빌리티의 퇴직연금 적립률은 법정 기준인 95%에 크게 못 미치는 39.76%에 그쳤어요.", highlight: "39.76%에 그쳤어요" },
    { role: "tip", act: "승", title: "약 3543억원 부족한 적립금",
      body: "적립한 퇴직연금은 2338억원으로 법정 최소적립금보다 약 3543억원 부족한 것으로 추산돼요.", highlight: "약 3543억원 부족한" },
    { role: "tip", act: "전", title: "올해 과태료 납부와 회사 측 단계적 해소 입장",
      body: "올해 과태료를 납부한 회사 측은 과거 경영난 여파라며 부족분을 매년 단계적으로 해소하겠다고 밝혔어요.", highlight: "매년 단계적으로 해소" },
    { role: "tip", act: "전", title: "고용노동부 첫 정기 근로감독",
      body: "고용노동부는 적립금이 부족한 상위 500개 사업장을 집중 점검하며 첫 정기 근로감독에 착수했어요.", highlight: "첫 정기 근로감독에 착수" },
    { role: "closing", act: "결", title: "적립금 점검과 단계적 해소", body: "", highlight: "적립금 점검", cta: "이 소식 어떻게 보세요?" },
  ],
};

test.each([["five", COPY], ["six", SIX_COPY]] as const)("real Korean %s-card narrative renders exact-size distinct PNGs", async (name, copy) => {
  const root = await createTempDir("card-render-");
  try {
    const images = await renderCards(copy, copy.slides.map((_, index) => syntheticBackground(index)),
      FONT,
      { category: "culture", editionDate: "2026.11.12", accountHandle: "demo_acct" });
    expect(images).toHaveLength(copy.slides.length);
    const hashes = new Set<string>();
    for (const [index, bytes] of images.entries()) {
      const path = join(root, `${index + 1}.png`);
      await Bun.write(path, bytes);
      const metadata = await Bun.file(path).image().metadata();
      expect([metadata.width, metadata.height, metadata.format]).toEqual([1080, 1350, "png"]);
      hashes.add(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
      if (process.env.SNS_CARD_SAMPLE_DIR) {
        await mkdir(process.env.SNS_CARD_SAMPLE_DIR, { recursive: true });
        await Bun.write(join(process.env.SNS_CARD_SAMPLE_DIR, `${name}-${index + 1}.png`), bytes);
      }
    }
    expect(hashes.size).toBe(copy.slides.length);
  } finally { await removeTempDir(root); }
}, 120_000);

test("calm hierarchy uses the shared deal-card tokens, one sans face, no boxes inside boxes, and separate photos", () => {
  const variants = COPY.slides.map((_, index) => cardHtml(COPY, index, `/background/${index}.png`, "/sans.ttf",
    { category: "culture", editionDate: "2026.11.12", accountHandle: "demo_acct" }));
  expect(variants[0]).toContain('<p class="dek">');
  expect(variants[0]).toContain('<time class="date" datetime="2026-11-12">2026.11.12</time>');
  expect(variants[0]).toContain("--accent:#3c7a5a;--accent-ink:#2d6347;--accent-tint:#e5efe8");
  expect(variants.every(html => !html.includes("CardSerif") && !html.includes("kicker") && !html.includes("deck-rule"))).toBe(true);
  expect(variants[0]).toContain("font-family:CardSans,sans-serif");
  expect(variants[0]).toContain("grid-template-columns:repeat(12,minmax(0,1fr))");
  expect(variants[0]).toContain("padding:var(--page-top) var(--page-x) var(--page-bottom)");
  expect(variants[0]).not.toContain('<p class="body">');
  expect(variants[1]).toContain('<p class="body">');
  expect(variants.every(html => !html.includes('class="badge"') && !html.includes('class="label"') &&
    !html.includes("act-kicker") && !html.includes("figure-tag"))).toBe(true);
  expect(variants.every(html => html.match(/class="category"/gu)?.length === 1 && !html.includes("section-label") && !html.includes("masthead"))).toBe(true);
  expect(variants.every(html => !html.includes("<blockquote") && !html.includes("border-left") && !html.includes("border-top") && !html.includes("backdrop-filter"))).toBe(true);
  expect(variants.at(-1)).toContain('<p class="cta">');
  expect(variants.at(-1)).not.toContain("출처");
  expect(variants.at(-1)).toContain('<span class="wordmark">@demo_acct</span>');
  expect(variants.at(-1)).toContain('<span class="folio">05 / 05</span>');
  expect(variants[0]).toContain('<span class="cue">넘겨보기 →</span>');
  expect(variants.slice(1).some(html => html.includes('class="cue"'))).toBe(false);
  expect(variants.at(-1)).toContain('<p class="save">저장해 두면 다시 보기 편해요</p>');
  expect(variants.map(html => html.match(/<i class="on">/gu)?.length ?? 0)).toEqual([1, 2, 3, 4, 5]);
  expect(variants.every(html => !html.includes("aspect-ratio:16/9") && !html.includes("text-decoration"))).toBe(true);
  expect(variants.every(html => html.includes("/sans-bold.ttf") && html.includes("font-weight:700") &&
    !html.includes("-webkit-text-stroke") && !html.includes("background:var(--accent)"))).toBe(true);
  expect(variants[0]).toContain("border-radius:999px");
  expect(variants[0]).not.toContain('<span class="category">문화</span><span class="cue">');
  expect(variants.at(-1)).toContain('<div class="cta-card"><p class="cta">');
  expect(variants.some((html, idx) => idx > 0 && idx < variants.length - 1 && html.includes("body.text-led{background:var(--paper);color:var(--ink)}"))).toBe(true);
  expect(variants.every(html => !html.includes("transform:scale"))).toBe(true);
  expect(new Set(variants.map(html => /<img alt="" src="([^"]+)"/u.exec(html)?.[1])).size).toBe(COPY.slides.length);
});
test("every slide puts the photo first and a photo-less slide renders a text-free editorial panel without act labels", () => {
  const options = { category: "culture" as const, editionDate: "2026.11.12", accountHandle: "demo_acct" };
  for (const [index] of SIX_COPY.slides.entries()) {
    const html = cardHtml(SIX_COPY, index, `/background/${index}.png`, "/sans.ttf", options);
    expect(html.indexOf('class="photo"')).toBeGreaterThan(0);
    expect(html.indexOf('class="photo"')).toBeLessThan(html.indexOf('class="copy"'));
    const photolessHtml = cardHtml(SIX_COPY, index, null, "/sans.ttf", options);
    expect(photolessHtml).toContain('<div class="photo photoless" aria-hidden="true"></div>');
    expect(photolessHtml).toContain('<span class="image-note">편집 디자인</span>');
    expect(photolessHtml).not.toContain(".photoless span");
    for (const act of ["기", "승", "전", "결"]) {
      expect(photolessHtml).not.toContain(`<span>${act}</span>`);
    }
  }
});
test("photo-less text-led and closing slides render distinct 1080x1350 PNGs without layout overflow", async () => {
  expect(selectSlideVariant(SIX_COPY, 2)).toBe("text-led");
  expect(SIX_COPY.slides[2]?.act).toBe("승");
  expect(selectSlideVariant(SIX_COPY, 5)).toBe("closing");
  expect(SIX_COPY.slides[5]?.act).toBe("결");
  const backgrounds = SIX_COPY.slides.map((_, index) => index === 2 || index === 5 ? null : syntheticBackground(index));
  const images = await renderCards(SIX_COPY, backgrounds, FONT,
    { category: "culture", editionDate: "2026.11.12", accountHandle: "demo_acct" });
  expect(images).toHaveLength(SIX_COPY.slides.length);
  const hashes = new Set<string>();
  for (const bytes of images) {
    const metadata = await new Bun.Image(bytes).metadata();
    expect([metadata.width, metadata.height, metadata.format]).toEqual([1080, 1350, "png"]);
    hashes.add(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
  }
  expect(hashes.size).toBe(SIX_COPY.slides.length);
}, 120_000);
test("public-data attribution renders on the closing PNG only", async () => {
  const backgrounds = COPY.slides.map((_, index) => syntheticBackground(index));
  const options = { editionDate: "2026.11.12", category: "finance" as const };
  const plain = await renderCards(COPY, backgrounds, FONT, options);
  const attributed = await renderCards(COPY, backgrounds, FONT,
    { ...options, attribution: "자료: 국토교통부 실거래가 공개시스템 · 11월 12일 조회" });
  const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  expect(attributed.slice(0, -1).map(digest)).toEqual(plain.slice(0, -1).map(digest));
  expect(digest(attributed[4]!)).not.toBe(digest(plain[4]!));
  if (process.env.SNS_CARD_SAMPLE_DIR)
    await Bun.write(join(process.env.SNS_CARD_SAMPLE_DIR, "public-data-closing.png"), attributed[4]!);
});
test("the sans font file must be present and absolute before rendering", async () => {
  const root = await createTempDir("card-fonts-");
  const backgrounds = COPY.slides.map((_, index) => syntheticBackground(index));
  try {
    await expect(renderCards(COPY, backgrounds, join(root, "missing-sans.ttf"))).rejects.toThrow("card_sans_font_missing");
    await expect(renderCards(COPY, backgrounds, "relative.ttf")).rejects.toThrow("card_sans_font_path_required");
  } finally { await removeTempDir(root); }
});
test("an undecodable sans fails instead of silently substituting a fallback font", async () => {
  const root = await createTempDir("card-bad-font-"), sansPath = join(root, "invalid.ttf");
  try {
    await Bun.write(sansPath, "not a font".repeat(200));
    await expect(renderCards(COPY, COPY.slides.map((_, index) => syntheticBackground(index)), sansPath))
      .rejects.toThrow("card_font_decode_failed");
  } finally { await removeTempDir(root); }
}, 120_000);
test("overflowing cover text is rejected by the real line and contrast-zone checks", async () => {
  const copy = { ...COPY, slides: [{ ...COPY.slides[0]!, title: COPY.slides[0]!.title + "\n추가 제목" }, ...COPY.slides.slice(1)] };
  await expect(renderCards(copy, copy.slides.map((_, index) => syntheticBackground(index)),
    FONT)).rejects.toThrow("card_layout_overflow");
}, 120_000);
test("body line overflow cannot push text or the folio outside the canvas", async () => {
  const copy = { ...COPY, slides: [COPY.slides[0]!, { ...COPY.slides[1]!, body: "반복 ".repeat(80).trim(),
    highlight: "반복" }, ...COPY.slides.slice(2)] };
  await expect(renderCards(copy, copy.slides.map((_, index) => syntheticBackground(index)),
    FONT)).rejects.toThrow("card_layout_overflow");
}, 120_000);
test("edition metadata uses KST, validates the account handle, and never invents a date", () => {
  expect(cardEditionDate(new Date("2026-11-12T15:00:00Z"))).toBe("2026.11.13");
  expect(() => cardHtml(COPY, 0, "/image.png", "/sans.ttf", { editionDate: "2026.02.30" })).toThrow("card_metadata_invalid");
  expect(() => cardHtml(COPY, 0, "/image.png", "/sans.ttf", { accountHandle: "<script>" })).toThrow("card_metadata_invalid");
});
test("missing or repeated backgrounds are refused before browser rendering", async () => {
  const background = syntheticBackground();
  await expect(renderCards(COPY, [background], "/unused")).rejects.toThrow("card_backgrounds_invalid");
  await expect(renderCards(COPY, COPY.slides.map(() => background), "/unused")).rejects.toThrow("card_backgrounds_invalid");
});
test("layout variants are chosen deterministically from slide role and grounded figures without consecutive figure-led slides", () => {
  expect(COPY.slides.map((_, index) => selectSlideVariant(COPY, index)))
    .toEqual(["cover", "photo-led", "text-led", "photo-led", "closing"]);
  expect(SIX_COPY.slides.map((_, index) => selectSlideVariant(SIX_COPY, index)))
    .toEqual(["cover", "photo-led", "text-led", "photo-led", "text-led", "closing"]);
  expect(FIGURE_SIX_COPY.slides.map((_, index) => selectSlideVariant(FIGURE_SIX_COPY, index)))
    .toEqual(["cover", "figure-led", "text-led", "photo-led", "figure-led", "closing"]);
  // Repeat calls return identical variant order.
  expect(FIGURE_SIX_COPY.slides.map((_, index) => selectSlideVariant(FIGURE_SIX_COPY, index)))
    .toEqual(["cover", "figure-led", "text-led", "photo-led", "figure-led", "closing"]);
});
test("a won amount written across units is one figure, never its last unit alone", () => {
  const slide = { ...FIGURE_SIX_COPY.slides[1]!, title: "분양 최고가",
    body: "전용 84㎡ 분양 최고가는 4억 4610만원이고 2029년 8월 입주 예정이에요.", highlight: "4억 4610만원" };
  expect(extractSlideFigure(slide)).toBe("4억 4610만원");
  expect(extractSlideFigure({ ...slide, body: "중위가격은 1억 2만 5000원이고 거래는 30건이에요.", highlight: "1억 2만 5000원" }))
    .toBe("1억 2만 5000원");
  expect(extractSlideFigure({ ...slide, body: "총 사업비는 3543억원이고 참여는 500개 기업이에요.", highlight: "3543억원" })).toBe("3543억원");
  // Official texts space the unit; the 2026-11-30 benefit sample showed the hero as a bare "330".
  expect(extractSlideFigure({ ...slide, title: "장려금 최대 330만 원", body: "맞벌이 가구는 최대 330만 원을 받아요.", highlight: "맞벌이" }))
    .toBe("330만 원");
  expect(extractSlideFigure({ ...slide, body: "호당 한도는 2억 5000만 원이고 금리는 연 2.45%예요.", highlight: "2억 5000만 원" }))
    .toBe("2억 5000만 원");
});
test("an area figure keeps its unit inside the figure span", () => {
  const slide = { ...FIGURE_SIX_COPY.slides[1]!, title: "전용 84㎡·59㎡ 중위가격", body: "전용 84㎡ 안팎 249건이 신고됐어요.", highlight: "신고됐어요" };
  expect(extractSlideFigure(slide)).toBe("84㎡");
  const copy = { ...FIGURE_SIX_COPY, slides: FIGURE_SIX_COPY.slides.map((other, index) => index === 1 ? slide : other) };
  expect(cardHtml(copy, 1, "/background/1.png", "/sans.ttf", { category: "finance", editionDate: "2026.11.13" }))
    .toContain('<span class="figure-inline">84㎡</span>');
});
test("figure-led variant extracts only verbatim numbers from that slide's own text and never invents or reformats", () => {
  expect(extractSlideFigure(FIGURE_SIX_COPY.slides[0]!)).toBeNull();
  expect(extractSlideFigure(FIGURE_SIX_COPY.slides[1]!)).toBe("39.76%");
  expect(extractSlideFigure(FIGURE_SIX_COPY.slides[2]!)).toBe("3543억원");
  expect(extractSlideFigure(FIGURE_SIX_COPY.slides[3]!)).toBeNull();
  expect(extractSlideFigure(FIGURE_SIX_COPY.slides[4]!)).toBe("500개");
  expect(extractSlideFigure(FIGURE_SIX_COPY.slides[5]!)).toBeNull();
  for (const [index, slide] of FIGURE_SIX_COPY.slides.entries()) {
    const figure = extractSlideFigure(slide);
    const html = cardHtml(FIGURE_SIX_COPY, index, `/background/${index}.png`, "/sans.ttf",
      { category: "finance", editionDate: "2026.11.13", accountHandle: "demo_acct" });
    if (selectSlideVariant(FIGURE_SIX_COPY, index) === "figure-led") {
      expect(figure).not.toBeNull();
      expect(slide.title.includes(figure!) || slide.body.includes(figure!)).toBe(true);
      expect(html).toContain(`<div class="hero-stat" aria-hidden="true">${figure}</div>`);
    } else {
      expect(html).not.toContain('class="hero-stat"');
    }
    expect(html).not.toContain("figure-numeral");
    expect(html).not.toContain("figure-rule");
    expect(html).not.toContain("act-kicker");
    expect(html).not.toContain("figure-tag");
  }
  const numericCoverHtml = cardHtml(
    { ...FIGURE_SIX_COPY, slides: [{ ...FIGURE_SIX_COPY.slides[0]!, title: "적립률 39.76%\n어떤 내용일까?", highlight: "적립률 39.76%" }, ...FIGURE_SIX_COPY.slides.slice(1)] },
    0, "/background/0.png", "/sans.ttf", { category: "finance", editionDate: "2026.11.13", accountHandle: "demo_acct" },
  );
  expect(numericCoverHtml).toContain('<h1><mark>적립률 <span class="figure-inline">39.76%</span></mark>\n어떤 내용일까?</h1>');
});
test("Korean typography binds trailing words and dependent nouns against orphans while keeping exact highlight markup", () => {
  const html4 = cardHtml(FIGURE_SIX_COPY, 3, "/background/3.png", "/sans.ttf", { category: "finance", editionDate: "2026.11.13" });
  expect(html4).toContain("회사&#160;측");
  expect(html4).toContain("회사&#160;측은");
  expect(html4).toContain("해소&#160;입장");
  expect(html4).toContain("경영난&#160;여파라며&#160;부족분을");
  expect(html4).toContain("<mark>매년 단계적으로 해소</mark>하겠다고&#160;밝혔어요.");
  const html2 = cardHtml(FIGURE_SIX_COPY, 1, "/background/1.png", "/sans.ttf", { category: "finance", editionDate: "2026.11.13" });
  expect(html2).toContain("<mark>39.76%에 그쳤어요</mark>");
});
test("the shared palette keeps WCAG AA contrast for text on paper and for the highlight tint", () => {
  expect(CARD_PALETTES).toHaveLength(1);
  for (const palette of CARD_PALETTES) {
    for (const text of [palette.ink, palette.muted, palette.accentInk])
      expect(cardContrast(text, palette.paper)).toBeGreaterThanOrEqual(4.5);
    for (const text of [palette.ink, palette.accentInk])
      expect(cardContrast(text, palette.accentTint)).toBeGreaterThanOrEqual(4.5);
  }
});
test("min and max copy lengths across figure-led, photo-led, and text-led variants render without overflow", async () => {
  const minMaxCopy: CardCopy = {
    mode: "hot",
    topic: "trend:퇴직연금적립부족",
    caption: "퇴직연금 적립 현황과 근로감독 소식을 정리해 봤어요.\n이번 점검에서 어떤 부분이 가장 눈여겨볼 점일까요?",
      slides: [
      { role: "cover", act: "기", title: "퇴직연금 적립 부족\n어떤 내용일까?", subtitle: "두산에너빌리티 적립률과 정기 근로감독 배경 정리", body: "", highlight: "퇴직연금 적립" },
      // figure-led with max-length title (22 chars) and long body (58 chars)
      { role: "tip", act: "승", title: "법정 기준 밑도는 퇴직연금 적립률과 현황",
        body: "두산에너빌리티의 퇴직연금 적립률은 법정 기준인 95%에 크게 못 미치는 39.76%에 그쳤어요.", highlight: "39.76%에 그쳤어요" },
      // text-led with short title and short body
      { role: "tip", act: "승", title: "부족분 단계적 해소",
        body: "회사 측은 부족분을 매년 단계적으로 해소하겠다고 밝혔어요.", highlight: "단계적으로 해소" },
      // photo-led with max-length title (22 chars) and long body (55 chars)
      { role: "tip", act: "전", title: "올해 과태료 납부와 회사 측 단계적 해소",
        body: "올해 과태료를 납부한 회사 측은 과거 경영난 여파라며 부족분을 매년 단계적으로 해소하겠다고 밝혔어요.", highlight: "매년 단계적으로 해소" },
      // figure-led with numeral in body
      { role: "tip", act: "전", title: "고용노동부 첫 정기 근로감독",
        body: "고용노동부는 적립금이 부족한 상위 500개 사업장을 집중 점검하며 첫 정기 근로감독에 착수했어요.", highlight: "첫 정기 근로감독에 착수" },
      { role: "closing", act: "결", title: "적립금 점검과 단계적 해소", body: "", highlight: "적립금 점검", cta: "이 소식 어떻게 보세요?" },
    ],
  };
  const images = await renderCards(minMaxCopy, minMaxCopy.slides.map((_, index) => syntheticBackground(index)),
    FONT,
    { category: "finance", editionDate: "2026.11.13", accountHandle: "demo_acct" });
  expect(images).toHaveLength(6);
}, 120_000);
