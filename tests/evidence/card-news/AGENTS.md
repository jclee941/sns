# CARD NEWS EVIDENCE

## OVERVIEW

Card-news pipeline regressions: 47 test files, 4 fixture modules, `fixtures/` feed and community captures. Own file (score 12, distinct domain): split host/API-image gate and fixtures imported by deals, webtoon and invitation-photo.

## WHERE TO LOOK

| Behavior | Files |
| --- | --- |
| Requests, daily slots, owner `request-card`, caps, orphan claims | `requests.test.ts` (775 lines, largest; no file >800), `owner-card`, `owner-topic`, `owner-copy-retry`, `admission` |
| Automatic publication and no-replay | `auto-publish.test.ts`, `publish.test.ts`, `register.test.ts`, `busy-exit.test.ts` |
| Candidates and cover hook (`coverHook` stored on candidate) | `candidates.test.ts`, `cover-hook.test.ts`, `hooks.test.ts` |
| Vision rate limit: fallback model (`CARD_VISION_FALLBACK_MODEL`) first, then wait or defer (`vision_rate_limited`, `retryAt`) | `vision-rate-limit.test.ts` |
| Trends, feeds, grounding, community | `trends`, `news-feed`, `article`, `community`, `relevance`, `token-relevance`, `category`, `evidence-quality`, `enrichment-budget` |
| Public-data schedule, CLI, official facts, fallback, reuse and PNG attribution | `requests`, `public-data`, `render` |
| Copy model and strict JSON | `chat-retry`, `caption-shape`, `narrative`, `paraphrase`, `quality` |
| Images (CPA Gemini default, explicit Flow or GPT) | `cpa-images`, `image-direction`, `background-fallback`, `media-retry`, `photos`, `photo-quality`, `provider-failures` |
| Render, layout, deal slides | `render`, `layout-fit`, `layout-fit-pipeline` (host-gated, no Chrome), `content`, `accessibility`, `deal-render`, `sample` (local only), `deploy-samples` (retired command refusal) |
| Previews, pacing, scheduling, performance | `preview`, `pacing`, `scheduler`, `performance` |

## FIXTURES

- `fixture.ts`: `COPY`, `BACKGROUND`, `FONT`, `cardClock`, `syntheticBackground`, `cpaImageResponse`, `requestedPrompt`; ~48 importers including `deals/`, `webtoon/`, `invitation-photo/`.
- `trends-fixture.ts`: `NEWS_NOW`, `rss`/`RSS`, `TREND`, `NEWS_SELECTION`, `NEWS_COPY`, `ARTICLE_PORTS`, `articleResponse`; ~26 importers.
- `review-fixture.ts`: `carouselNetwork` (fake Telegram + Graph carousel endpoints).
- `live-shape-fixture.ts`: real-shaped RSS items (`item`, `supportedBody`, `LIVE_SHAPE_RSS`).
- `fixtures/google-news-top.xml`, `fixtures/community/` (HTML captures, feed, resolution JSON) are sanitized captures, not live sources.

## GATE

- Directory is in `scripts/release/suites-browser.txt`: the whole suite runs inside the built API image at release.
- 14 files render through Bun.WebView Chrome and are listed one by one in `scripts/release/suites-excluded.txt` (`admission`, `background-fallback`, `content`, `deal-render`, `layout-fit`, `owner-copy-retry`, `owner-topic`, `pacing`, `paraphrase`, `photo-quality`, `photos`, `provider-failures`, `render`, `sample`); every other file runs on each PR host gate. A new rendering test must be added there.

## CONVENTIONS

- Advance `cardClock` through KST slots; never sleep or read the wall clock.
- Trusted `SNS_CARD_AUTO_PUBLISH` comes from the temporary runtime file; ambient env may only disable it.
- Image model assertions: CPA Gemini `NANO_BANANA_IMAGE_MODEL` default, Flow for explicit `FLOW_IMAGE_MODEL`, GPT transport for explicit `SNS_CARD_IMAGE_MODEL=gpt-image-*`.

## ANTI-PATTERNS

- Never retry an unresolved Graph attempt or resend an uncertain Telegram preview.
- Never let a past KST day's request become today's selection.
- Never fall back from a Flow failure to GPT.
- Never feed community comments or RSS popularity claims into copy facts.
- Never spend a copy-generation attempt on a thin or caption-only snippet.
