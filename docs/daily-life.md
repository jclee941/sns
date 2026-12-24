# Daily-life post content

Daily-life photos and text posts are paused at the owner's request as of December 1, 2026. The generator and publisher runtime files set `SNS_DAILY_LIFE=false`, and the publisher also sets `SNS_DAILY_AUTO_PUBLISH=false`. The pause covers previously approved daily-life drafts. Deployments no longer send samples. Resume only on an explicit owner request.

The owner's November 19, 2026 cadence decision originally added one automatic daily-life
post per KST day at about 22:00 ("게시시각: 18시 카드·20시 특가·22시
일상(추천)각1회"), with AI-mention comments hidden only on that post. The
owner's addition the same day fixes its
content: the post shows the primary persona's own everyday life, never generic tips or a
third party's story. On November 24, 2026 the owner kept automatic posting
on and made the photo optional: "사진없어도그냥 커뮤니티 하는거처럼".

`src/content/daily-life.ts` is the content contract the 22:00 job uses:

- **Scenes.** Persona facts (home, commute, job, tastes) live only in
  `PERSONAS.eunji.profile` (`src/config/personas.ts`). `DAILY_LIFE_SCENES`
  are generic slots: eight weekday ones (morning, commute, work, lunch, the way
  home, a shop on the way, dinner, after-work) and five weekend ones (errand,
  home, cafe, late breakfast, night). Each scene prompt carries the profile and tells the
  image model to derive the details only from it. `pickDailyLifeScene` uses
  the KST weekday, so a weekday post never shows weekend errands and a weekend
  post never shows the office. It rotates by the number already authored.
- **Life details.** Persona details (loaded from `SNS_PERSONAS_FILE` or synthetic defaults in `src/config/personas.ts`): the eleven posts of
  November 19-29 named nothing only she would say, because the profile holds
  five facts and the scenes are generic. `PERSONAS.eunji.life` now lists her
  concrete everyday details by area (`work`, `commute`, `home`, `food`, `rest`,
  `weekend`). Each scene names the areas it can carry. The daily selector filters
  time- or place-specific habits for that scene before rotating by KST day.
  After an owner rejection it excludes the rejected detail and shows the writer
  the rejected text to avoid repeating its subject. New drafts store `dailyLifeDetailId`;
  for older drafts the selector reconstructs the original rotation from the scene and date. The
  caption prompt tells the writer to work that one detail in as something that
  happened today, and the photo prompt receives it too so text and image agree.
  To keep posts fresh, add details to that list; nothing else needs to change.
  The webtoon reads the same list for its topic scope, and the card caption
  reads `profile`, so no generator keeps its own copy of who she is.
- **Angles.** Owner 2026-11-30 ("일상글 너무똑같아"): six posts in a row were
  one line restating the scene and ending "다들 ...?". `pickDailyLifeAngle`
  gives each KST day one of `DAILY_LIFE_ANGLES` (a gripe, a small joy, a
  question, food, a slip, tomorrow) with its own length; only one angle asks the
  reader anything. The caption says one concrete thing inside the scene instead
  of restating it, and `validDailyLifeCaption` refuses a "다들 ...?" question
  while either of the two newest daily-life posts already has one.
- **Photo.** When daily-life generation is enabled, `SNS_DAILY_IMAGE_MODEL` defaults to
  `DEFAULT_DAILY_IMAGE_MODEL` (`NANO_BANANA_IMAGE_MODEL`). It requests one face-free 3:4 photograph through Gemini
  `generateContent` using the scene prompt alone. Explicit `gpt-image-*` overrides use
  the CPA generations endpoint. An unavailable photo leaves the existing text-only path.
- **Caption.** `dailyLifeCaptionPrompt` frames the writer as the primary persona posting
  her own day in first-person 반말, like chatting on a community board: an
  everyday thought, small complaint or a casual question for readers. It passes the configured persona profile as
  fiction, takes home, commute, job and tastes only from it, and forbids inventing the
  real account owner's name, company, colleagues or home. The owner's rule
  applies: plain 반말 in one to four short lines (at most 40 characters each),
  no hashtags or commas, nothing 느끼하거나 오글거리는, no diary-style paragraphs.
  The caption writer receives the generated image bytes. A separate model call compares the
  caption against those same bytes and quotes a concrete visible feature from the caption.
  Text-only posts must stand alone without referring to a photo or attachment.
  Persona evidence remains optional untrusted taste context.
- **Validator.** `validDailyLifeCaption` refuses photo captions without that observed phrase and matching image digest and text-only posts that refer to an attachment. In both cases it
  refuses polite endings, tips or recommendations, reported hearsay,
  스하리/반하리 exchange wording, AI, GPT, generation or automation words, 느끼
  or 오글 wording, ads, tags or links, more than four lines or sentences, a line
  over 40 characters, over the 500-character limit, or duplicating a known
  text. Commas are removed like other originals. The photo prompt asks for a
  natural phone snapshot with no visible face, readable text or personal
  records, Owner choice "장면 위주" then "다리 대놓고보이지말고 은근히보이게수정"
(2026-11-19): the scene (place, objects, light, view) is the subject. A hand or
arm may appear incidentally and a knee or part of a leg only partially at the
frame edge in a natural pose, never centered, never a close-up, never the
subject. The persona's established look applies only when such a body part
happens to be visible.

- **Season and weather.** Owner 2026-11-21, "일상글 날씨계절에맞는거올려야하니까":
  `dailyLifeSeason` maps the KST month to a season (November is 늦가을/초겨울,
  July 여름) whose clothing, light and plants both the photo prompt and the
  caption prompt must match. `fetchDailyWeather` reads today's KST forecast for
  the configured weather coordinates (default 37.57N 126.98E, overridable via persona `weatherPoint`) from the free Open-Meteo API (`weather_code`,
  daily max/min, 5-second timeout). Only a complete same-day answer with a
  known code is used; on any failure it logs `daily_weather_unavailable`, the
  post keeps the season only and the caption prompt forbids any weather claim.

Regression: `tests/evidence/invitation-photo/daily-life.test.ts`. It checks
that the prompt carries the persona daily-life framing, the scene pools by
weekday, the validator's accept/refuse cases, and the reference versus
text-scene photo route. These tests make no provider or Threads calls.

## Generation, publication and AI-mention hiding

- **Generation.** The `daily-life` scheduler job runs `review-cli.ts
  daily-tick` every 15 minutes from 21:00 to 22:45 KST under
  `/state/review-generation.lock`. It does nothing (`daily_life_disabled`)
  unless the generator runtime file sets `SNS_DAILY_LIFE=true`; an ambient
  value can only disable it. `dailyLifeGenerationGate` admits one candidate
  per KST day, a second only after the owner rejected the first, and none once
  the day's daily-life post was attempted. The candidate is a normal review
  draft with `normalTheme: "daily-life"`, the scene id in `inviteScene` and
  the CPA provenance (`scene: "daily-life:<id>"`) when a photo is attached.
  With no photo it has `ownerReview.media: null` and no image provenance.
- **Preview.** The preview goes to the card-news topic. While the publisher's
  projection reports the daily grant, a scheduled candidate carries only a reject button and a
  note about the 22:00 KST start. A missing or disabled plan suppresses automatic generation and preview.
  Existing owner-review candidates keep their approval rules. Owner 2026-11-21, "내가승인하면올리게끔버튼제공": with the
  grant off, an approve press goes through the exact callback approval and the
  `approved-post` watcher, which publishes the original through Graph
  (`executeApproved` routes daily-life there) inside 17:00-01:00 KST under the
  same one-per-day cap, no-replay rule and AI-mention hiding.
- **Publication.** `SNS_DAILY_AUTO_PUBLISH=true` in the credentialed
  publisher runtime file grants automatic publication; an ambient value can
  only disable it. The existing automatic dispatcher (`card-auto-dispatch.ts`)
  publishes the current KST day's sent, unrejected, untouched candidate as one
  Graph original from 22:00 KST, inside the 17:00-01:00 window. It uses the
  existing Graph TEXT container creation for text-only posts, skipping
  media staging; both types share the publish locks, reservation and exact
  readback before recording success. It writes the
  immutable `autoPublish` marker (`SNS_DAILY_AUTO_PUBLISH`,
  `daily-auto-<KST day>`) before the reservation, never replays an unresolved
  attempt, and reports the result once in the card topic. One daily-life post
  is published per KST day; it owns that day's ordinary slot, so other ordinary
  posts after it are refused while an earlier ordinary post does not displace
  it.
- **AI-mention hiding.** The comments job reads the direct replies of the
  daily-life posts published in the last week, and only those, and hides
  (never deletes) replies that mention AI: `ai` or `gpt` as a standalone word,
  에이아이, 인공지능 or 챗GPT (`mentionsAi`). Each hide is reserved in
  `ai-comment-hides-<account>.json` and settled only by a status read, so an
  uncertain hide is retried only after a read proves the reply is visible.
  Those replies are never liked or answered. Card, deal and every other post's
  comments are untouched.

Regression: `tests/evidence/invitation-photo/daily-life-publish.test.ts` and
`tests/evidence/ai-comment-hide/`.
