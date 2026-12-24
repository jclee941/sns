# Card news publication

The November 19, 2026 owner decision, "하루 1회 : 일상글( 댓글 ai언급 시 숨김처리) , 카드뉴스 ,쿠파스"
with "게시시각: 18시 카드·20시 특가·22시 일상(추천)각1회", authorizes one automatic
news card (from 18:00 KST) and one automatic Coupang deal (from 20:00 KST) per KST day.
It supersedes the November 16 "카드뉴스3 : 쿠팡특가1" three-card cadence.
Deals use their own trusted runtime grant, quota, source evidence and
affiliate-link receipts; see `docs/coupang-deals.md`.

Set `SNS_CARD_AUTO_PUBLISH=true` only in the credentialed publisher runtime
and `SNS_CARD_AUTO_DAILY=true` in the private generation runtime.
Both runtimes retain `SNS_CARD_NEWS_ENABLED=true` and the existing card-topic
and account bindings. Ambient values can disable, never grant, automatic
publication. Keep the candidate limit absent (default five) or at least two.
Generation slots are 11:00, 15:00 and 17:00 KST. Their first/retry request IDs
are 1/2, 3/4 and 5/6; each retry requires a known failure without a draft and
a 30-minute delay. Interrupted claims are never replayed. The 15:00 and 17:00 slots
and any retry are backups: while today's unrejected automatic candidate or any
card attempt exists they are recorded `done` with reason `card_daily_covered`
and generate nothing. From 18:00 through 23:30 KST, a minute tick with no
coverage and no pending or claimed card request queues `card-auto-<day>-7`
and then `-8`, `-9`, etc., at least 30 minutes apart. An owner rejection of
today's card stops automatic generation for that day. A failed request also
keeps a bounded `detail` (failing step token, `elapsedMs`) beside its reason.

Automatic, approved and owner-topic cards share one publication per KST
calendar day while the card grant is configured. The normal publication
window is 17:00 inclusive to 01:00 exclusive; the automatic card is not
dispatched before 18:00 KST and, if generation finishes later, publishes as
soon as it is ready the same KST day. Deals require at least one hour from a
news card in either direction. For example, the card at 18:00 and the deal at
20:00 fit; these are earliest times, not guaranteed provider delivery times.
Owner-topic cards keep their immediate window/18:00 exemption, but share the
one-card cap and deal spacing, so an owner card published earlier that day
leaves no slot for the automatic card.

Automatic cards require a sent preview in the card topic, no rejection and
the current day's request. The preview has a reject button and no approve
button. The publisher reserves an immutable `autoPublish` grant instead of
writing approval fields; unresolved publication and notification attempts
never repeat. The existing watcher projects credential-free preview policy
and must be restarted when first enabling either automatic grant.
Since December 17, 2026, deployments do not send samples. Scheduled previews require the matching account's
publisher plan both before automatic generation and when reserving delivery. A plan withdrawn during rendering
leaves the draft private and records `scheduled_preview_disabled`. Explicit owner review requests retain their
existing approval rules. Only the credentialed publisher may authorize publication.
Jieun and unrelated originals remain disabled. No production runtime or
cluster activation is performed by these repository changes.
Card backgrounds use CPA’s Gemini model `DEFAULT_CARD_IMAGE_MODEL` (`NANO_BANANA_IMAGE_MODEL`). The former Flow and GPT selections remain available as explicit model settings.

## Public-data cards

Owner decision, 2026-11-30: "openapi 공공데이터 활용해서 카드뉴스같은정보고도화해줘",
then "데이터 카드 추가", "주 3회 화·목·토", and "세 종류 전부".
With `SNS_CARD_PUBLIC_DATA=true` in the **generator runtime file**, automatic
requests prefer these official sources on the corresponding KST day:

| KST day | `--data` | Official source |
| --- | --- | --- |
| Tuesday | `subscription` | 한국부동산원 청약홈 apartment subscription announcements |
| Thursday | `benefit` | 행정안전부 정부24 public benefits |
| Saturday | `trade` | 국토교통부 실거래가 공개시스템 reported apartment sales |

Ambient settings can disable this grant but cannot enable it. The existing
`SNS_CARD_AUTO_DAILY` grant, slots, retries, previews and one-publication cap
are unchanged. On other days, or with the schedule off, automatic requests
use news. The same request falls back to ordinary news when the portal is
unavailable, a subject has fewer than five facts, the model declines the
facts or twice returns a copy that cannot be used (`copy_rejected`), or the
copy fits the slides only by losing words (`layout_overflow`): an official
figure is never trimmed to fit. Because of that a data card gets six
shorten rounds instead of three (`CARD_PUBLIC_DATA_SHORTEN_ROUNDS`) and its
prompt states what the single-line fields really hold (`DATA_LIMITS`: cover
first line 13 characters, cover question 14, closing title 18, measured with
full-width Hangul), and a fallback logs the overflowing fields. The portal
lookup starts no request after 60
seconds (`CARD_PUBLIC_DATA_LOOKUP_MS`), which keeps lookup plus generation
inside the card job's timeout.

What each kind selects (`src/content/card-news-public-data.ts`):

- `subscription`: apartments whose application opens from tomorrow through
  the seventh KST day (the fourteenth when fewer than two unused ones open),
  the three largest by supplied households; their dates, the two most
  supplied types with the top sale price, and the move-in month.
- `benefit`: one field per week in turn (`BENEFIT_FIELDS`), the three most
  viewed services a central ministry or public institution offers to
  individuals or households; purpose, eligibility, support, deadline and
  application method, quoted by whole lines. The first line of a condition
  is always quoted whole, however long; later lines follow while the quote
  stays within its limit, and dropped lines are marked for the copy model
  (never printed).
- `trade`: last month's reported apartment sales for one Seoul scope per
  week in turn (`TRADE_SCOPES`), cancelled contracts removed; the three
  highest prices, the 84 and 59 square metre medians, price bands and the
  busiest districts, each stated with the day the reports were read.

The generator process reads `DATA_GO_KR_SERVICE_KEY` from the Secret's
environment injection, not the runtime file. Without it, the portal path
returns `key_missing` and generation continues with news.
`card_public_data_selected` records the selected kind, reuse key and fact
count. `card_public_data_unavailable` records the kind and a closed reason.

Data cards store their reuse key and official article URLs; those from the
last 56 days are supplied to the public-data selector even if their preview
was rejected or never published. They also count in ordinary seven-day
card history. Their generated-photo carousel prints the official source
and KST lookup date on the closing slide only.

```sh
bun src/review/review-cli.ts request-card --data subscription
bun src/review/review-cli.ts card-news-sample --out /tmp/card-data-sample --data benefit
```

Both commands accept any of the three kinds without the schedule grant.
`request-card --data` cannot be combined with `--topic` and uses the same
owner request cap and immediate-publication rules as an owner topic.
The sample uses empty reuse history and does not queue, preview or publish.

## Inspect quality before enabling

```sh
SNS_ENV_PATH=/absolute/path/to/model-only.env \
SNS_CARD_FONT_PATH=/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf \
SNS_CARD_SERIF_FONT_PATH=/usr/share/fonts/truetype/nanum/NanumMyeongjo.ttf \
bun --no-env-file src/review/review-cli.ts \
  card-news-sample --out /tmp/card-news-live-sample
```

Use a new or empty output directory. Hot topics are now the default:
the command first reads Google Trends KR daily RSS, then downloads the top
one to three linked articles for each attempted topic. Carbon explains the
article body in plain language rather than repeating headlines. It tries
up to three grounded topics. After copy passes, Flow generates one separate
background per slide, with at most two extra requests for duplicate images.
It composites five or six real slide PNGs and writes `01.png`
through the final slide plus `caption.txt`. It does not resolve an account,
read or write the draft store, contact Telegram/Threads, approve anything,
or change runtime configuration. Model configuration comes from
`SNS_ENV_PATH` and the `CLIPROXY_API_KEY`, `SNS_LLM_BASE_URL`,
`SNS_CARD_LLM_MODEL`, `SNS_CARD_JUDGE_MODEL`, `SNS_CARD_IMAGE_MODEL`, `SNS_CARD_FONT_PATH` and
`SNS_CARD_SERIF_FONT_PATH` process overrides.
Without an explicit environment path, a process API key can supply
model-only configuration without a file.

`SNS_CARD_LLM_MODEL` selects the copy model (default `DEFAULT_CARD_LLM_MODEL`).
`SNS_CARD_JUDGE_MODEL` selects the independent, vision-capable background
relevance judge (default `DEFAULT_CARD_JUDGE_MODEL`). On schema mismatch
(`InvalidChatOutput`) or an unavailable provider (`408`/`425`/`429`/`5xx`, or 400
`model_not_found`/`unknown provider`), card copy automatically walks
`DEFAULT_MODEL_CHAIN`, skipping unserved models from `GET /models` (card calls
pass the card deadline signal directly and omit `SNS_LLM_FALLBACK_MODELS`, so
stalls do not trigger chain fallback and `SNS_LLM_FALLBACK_MODELS` is not read);
at the `completeCardChat` boundary, `network_error` or a transient HTTP failure
retries once after `CARD_CHAT_RETRY_MS` (`CARD_CHAT_ATTEMPTS` = 2) within the
budget. The background judge and lead-scene steps stay off `DEFAULT_MODEL_CHAIN`,
switch to `CARD_VISION_FALLBACK_MODEL` on the first `429` or 400 not-served
refusal, and retry transient failures within the same budget.
A replacement judge must accept image input. Validate changes with the sample
before enabling them.

`--mode hot` selects the same default explicitly. `--mode tips` selects
the earlier everyday-tip catalog explicitly; it is never a fallback:

```sh
bun src/review/review-cli.ts card-news-sample --mode tips --out /tmp/card-news-tips
bun src/review/review-cli.ts generate --kind card-news --mode hot
```

Requested production cards default to hot topics too. A malformed or
failed RSS fetch produces no card. Insufficient Korean evidence or three
rejected copy attempts return `no_action: no_qualifying_topic` before any
image request. An unsuccessful topic never triggers a tips fallback.
Each topic's selected/excluded decision and reason are printed as
`card_topic_decision` JSON on stderr. Model validation failures also carry
a bounded internal reason code and the offending `term` (at most 40
characters, with credentials/URLs/control characters scrubbed). A schema
failure without a specific term uses its internal reason code in that field.
Prompts and provider response bodies are not logged; stdout retains the CLI result.
`card_step_error` reports the step, failure class, HTTP status and status class
without the chat provider response body. Check it for
`card_copy_provider_failed` or `background_judge_failed` in the request ledger.
`card_background_error` reports the image request status and status class separately.
The sample maps `CardNewsError` with `no_qualifying_topic` to `no_action`,
including reconstructed errors whose module identity differs. Unexpected
sample failures retain `operation_failed` on stdout and emit one
`card_sample_error` JSON diagnostic on stderr: `name` (at most 60
characters) and `message` (at most 200), without depending on a stack.
An `excluded` diagnostic means that item was not selected in this run
(for example reused evidence, insufficient facts, rejected copy, the
attempt cap or a lower traffic rank), never a subject-category ban.

The sample is not an approvable candidate. Any owner-requested delivery of
these sample files belongs only in the configured card-news topic.
Production preview generation remains a separate owner-requested operation.

Current local samples at `/tmp/card-news-sample-v3/1.png` through `5.png`
use a synthetic geometric background and fictional source fixtures.
They show the two-line cover hook/subtitle, numbered body slides,
exact phrase highlights, one consistent accent and takeaway/CTA/credits;
they are not live news or Flow quality evidence.

## Runtime prerequisites

Bun 1.4.2, an installed Chromium executable and a browser-decodable Korean
font are required. The compositor starts an isolated ephemeral Chrome,
never attaches to the owner's session browser, and serves its in-memory
font/background on a temporary loopback listener. It waits for font and
image decoding, rejects overflowing layouts, and checks every output is
exactly 1080 by 1350. Chrome receives exactly the production-verified
`--no-sandbox` and `--disable-dev-shm-usage` arguments for the root-run
Debian worker. Its page is locally generated HTML under `default-src 'none'`;
only in-process loopback images/font and inline template styles are allowed.

The production API image currently cannot include Chromium: the operator
reported registry HTTP 413 on its large layer. This revision does not edit
Dockerfiles or provide a browser-free renderer. Card compositing requires
a runtime with an installed Chromium executable and its shared libraries,
Bun WebView support, loopback binding, writable ephemeral browser storage,
and `SNS_CARD_FONT_PATH` pointing to a browser-decodable Korean font such as
`/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf`. Without those
prerequisites, production rendering remains unavailable. No image was
rebuilt, deployed or enabled here. The owner's session browser is not
used for card rendering.
The locally installed `NanumGothic.ttf`
failed Chromium's font decoder; `NanumBarunGothic.ttf` rendered correctly.
Missing or unusable fonts fail instead of silently using fallback glyphs.

## Owner requests and configuration

The November 13 correction, "그래 스케불로하지말고 생성하면 생성되게",
replaces fixed generation times. In the configured **카드뉴스** topic,
the configured owner sends exactly **`생성`**, **`/card`**, or
**`카드뉴스 생성`** (surrounding whitespace is ignored), or presses
**새 카드뉴스 만들기**. Other users, topics and command text cannot
request generation. The dedicated poller sends one standing control
message, and each candidate's decision anchor also has the new-card
button below its unchanged approve/reject buttons. Approve still selects
and immediately publishes exactly that candidate through the separate
credentialed publisher.

The poller acknowledges accepted text or button requests with
"요청 접수: 생성 중". It saves one durable request per Telegram update
under the shared content root in
`card-news-requests-<account-id>.json`, never under either service's
private `/state`. The versioned strict parser binds the account, owner
list, chat and card topic. Each record carries an id, requestedAt,
source, requesterId, pending/claimed/done/failed status and reason.
Synced atomic replacement happens under the existing account store lock.
Malformed state stops generation and stays untouched for diagnosis.
The stored control-message receipt prevents duplicate standing controls;
an uncertain reserved control is never resent automatically.

`JOBS["card-news"]` now runs `card-news-tick` every minute (`* * * * *`,
Asia/Seoul) under the existing generation lock and 1,800-second timeout.
No pending request means no generation at any hour. One tick claims
exactly one request, in request order, and can generate only one
candidate. With `SNS_CARD_AUTO_DAILY=true`, the three automatic slots above
also enqueue once after their time has arrived.
Unclaimed requests expire after 30 minutes with one short topic reply.
A claimed request is never replayed after interruption: it may already
own a stored candidate or an uncertain preview. Fresh requests reserve
the remaining daily candidate capacity, so a sixth request is refused
immediately instead of joining the queue. A generation failure sends
one plain-Korean reason in the card topic; on success the candidate
album and its automatic reject-only or manual approve/reject anchor are the answer. Outcome state is
reserved before sending, and uncertain deliveries never resend.
A proven account-lock refusal before any generation returns the request
to pending. A stored candidate's `requestId` associates it with its
claim so request admission never counts that candidate twice.

The operator can still explicitly generate one candidate immediately:

```sh
bun src/review/review-cli.ts generate --kind card-news
```

This uses the same daily cap without a queue or time-slot gate.
`generate --kind card-news --topic "<2-40 characters>"` makes one candidate for a topic the owner names, using that topic's Google News RSS search and the same evidence, copy, image and preview rules, with `card_topic_decision` source `owner_request`.
It skips ranking, the daily category preference and the reused-topic exclusion, but never the evidence rules, the daily candidate limit or exact owner approval; insufficient evidence returns `no_qualifying_topic` without a draft or another topic.
`request-card --topic "<text>"` queues a `card-owner-<KST day>-N` request that the minute tick generates this way and the publisher posts under the automatic card grant without approval, outside the 17:00-01:00 window and the 2-hour spacing, within the three-per-day cap. A rejected copy for an owner-named topic is requested again for the same topic and facts (3 copy attempts in total), the retry prompt names only the typed rejection and the allowed fact ids, and `invalid_evidence` events carry a structural `term` (`evidence_missing`, `evidence_count`, `evidence_duplicate`, `evidence_index_out_of_range` or `evidence_not_found`).
Both sample and operator generation default absent font paths to
`/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf` and
`/usr/share/fonts/truetype/nanum/NanumMyeongjo.ttf`. Explicit paths still
must be absolute and the renderer must be able to decode the actual fonts.

The November 13, 2026 manual-selection correction, "아니 5개 중에선택할수잇게 제공하게",
replaces the earlier ten-per-day request. Offer up to **five private
candidates** for the owner to choose from. Each candidate has its own
approve/reject buttons. Selecting two publishes exactly those two through
the exact-approved publisher; there is no approval of a batch or automatic
selection of the remaining candidates.

Keep the existing model-only generation runtime and sanitized button
runtime separate from the credentialed publisher runtime. Do not copy
Threads credentials into either private worker.

Configure the generation runtime (leave `SNS_CARD_LLM_MODEL` / `SNS_CARD_IMAGE_MODEL` unset to follow `src/config/models.ts`; set only to override):

```text
SNS_CARD_NEWS_ENABLED=true
SNS_CARD_NEWS_CANDIDATES=5
SNS_CARD_FONT_PATH=/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf
SNS_CARD_SERIF_FONT_PATH=/usr/share/fonts/truetype/nanum/NanumMyeongjo.ttf
SNS_CARD_REVIEW_THREAD_ID=42
```

Retain its existing Eunji account binding, `SNS_OPERATION_MODE=review`,
model API key/base and review chat binding. The existing dedicated bot
secret retains `SNS_REVIEW_CHAT_ID=-1001234567890` and ordinary
`SNS_REVIEW_THREAD_ID=5`. The card route is the separately configured
`SNS_CARD_REVIEW_THREAD_ID=42`, topic **카드뉴스**, using
`example_review_bot`. Configure that card thread ID in the generation,
sanitized button and credentialed publisher runtime views. Card previews,
buttons and publication feedback never fall back to thread 5, General,
a bare room or a direct message. Other review kinds keep their old route.

The credentialed Eunji publisher additionally needs:

```text
SNS_CARD_NEWS_ENABLED=true
SNS_CARD_NEWS_CANDIDATES=5
SNS_CARD_REVIEW_THREAD_ID=42
SNS_PUBLIC_MEDIA_BASE=https://sns.example.com
```

Its official app-scoped account ID, access token and required publishing
permission must be valid. Graph holds remain stops even when the web
session works. The source selects the existing Graph approved-publish path
for these carousels; it never guesses a private carousel endpoint or
replays an uncertain attempt through another transport.

`SNS_CARD_NEWS_CANDIDATES` defaults to 5 only when absent. Its only valid
explicit values are the integers `1` through `5`; empty, malformed,
fractional and out-of-range values fail closed to **1**. Read it from the
trusted generation, sanitized button and publisher files, using the same
value in all three so request admission and execution agree.
An ambient variable cannot raise either quota. The obsolete
`SNS_CARD_NEWS_DAILY` setting has no effect.

Candidate and publication quotas now both belong to the **KST calendar
day, 00:00 inclusive to 24:00 exclusive**. They reset at midnight.
Rejected and pending sets consume that generation day's candidate count.
Stored `cardCandidate` metadata includes `day`, `number`, `total`, `tick`,
the optional Telegram `requestId`,
and selected article URL/title evidence. CLI results/list entries expose
the machine `candidate` field; album captions and button anchors display
`[2026-11-13 카드뉴스 후보 1/5]` through `5/5` (or the configured total).
These labels are private review text and are not added to the public caption.
New candidates have no slot field. Historical slot metadata remains
readable and immutable, without influencing generation admission.
Generation that finishes after midnight counts against its completion day.

An unapproved candidate remains selectable until **01:00 KST of the
next calendar day**, exclusive. A November 13 20:00 candidate can be
approved at November 14 00:30; it publishes immediately and consumes a
November 14 publication slot. At 01:00 it expires in place and cannot be
newly offered, approved or published. Candidates retain their text,
decisions and media without being recycled into fresh candidates.
Existing settled publication and unknown-effect records remain readable
and are never replayed. Only the separately granted automatic paths can
publish without approval; their request must belong to the current KST day.
Historical candidates keep their original immutable metadata and labels;
quota and expiry calculations use their actual KST creation date without
rewriting their approvals or treating 00:30 as the preceding day.

Successful and unresolved card publications reserve this separate calendar-day
quota: three while the automatic grant is configured, otherwise up to the
configured candidate count. Every other original kind keeps
its existing one-per-KST-calendar-day admission; an existing non-card
original still blocks card publication on that KST calendar day. Ordinary
posts, photo invitations and unrelated advertisements stay disabled.
Without the card automatic grant, valid card approvals retain immediate
publication before expiry. With it, approved cards also wait for the
17:00-01:00 window, except owner-topic cards as described above.
Every other kind retains its existing posting window and daily policy.
Long carousel preparation rechecks candidate expiry,
exact approval/account/route, current provider hold and calendar-day
admission immediately before the final publication request.

The `review-generate` service runs the fixed **`card-news`** job.
It does not use a generation-job interpolation variable.
The existing `review-buttons` and `approved-post` services retain
their roles. Their profiles and `runtime/locks/review-posts.enabled` marker
remain operator-controlled; this source change does not alter activation.
`auto-post` stays off.

`image.env` accepts only the two existing image pins; adding an application
setting causes GitOps to reject it with `GITOPS_INVALID_IMAGE`.
The fixed `card-news` service command needs no extra setting there.
The three explicit service/profile
pairs are `review-generate` for generation and previews, `review-buttons`
for decisions, and `approved-post` for exact approved publishing. Keep
`auto-post` off. The GitOps `runtime/locks/review-posts.enabled` marker is an
additional operator-controlled activation gate; this task does not create it.

Use these existing file boundaries in the runtime:

| Host file | Required card settings and role |
| --- | --- |
| `runtime/review-generation/runtime.env` | Model-only generation config, mounted as `/state/runtime.env` in `review-generate`: `SNS_OPERATION_MODE=review`, `SNS_CARD_NEWS_ENABLED=true`, `SNS_CARD_NEWS_CANDIDATES=5`, `SNS_CARD_REVIEW_THREAD_ID=42`, the font paths above, `CLIPROXY_API_KEY`, optional `SNS_CARD_LLM_MODEL`/`SNS_CARD_IMAGE_MODEL` (leave unset to follow `src/config/models.ts`; set only to override), and optional `SNS_LLM_BASE_URL` (default `DEFAULT_LLM_BASE_URL`). Retain the existing Eunji account, review chat and owner binding; no Threads access token. |
| `runtime/review-buttons/runtime.env` | Sanitized button binding, mounted as `/state/runtime.env` in `review-buttons`: retain `SNS_OPERATION_MODE=review`, Eunji account/owner/chat binding, `SNS_THREADS_TRANSPORT=web-api`, ordinary `SNS_REVIEW_THREAD_ID=5`, and set `SNS_CARD_REVIEW_THREAD_ID=42` and `SNS_CARD_NEWS_CANDIDATES=5` to match generation. No model or Threads credentials are needed here. |
| `runtime/runtime.env` | Credentialed publisher config, mounted as `/state/runtime.env` in `approved-post`: `SNS_CARD_NEWS_ENABLED=true`, `SNS_CARD_NEWS_CANDIDATES=5`, `SNS_CARD_REVIEW_THREAD_ID=42`, `SNS_PUBLIC_MEDIA_BASE=https://sns.example.com`, `SNS_OPERATION_MODE=review`, `SNS_THREADS_TRANSPORT=web-api`, existing owner/chat binding and valid app-scoped Threads account/token. Keep `SNS_EUNJI_AUTO_POSTS_ENABLED` absent or false. |
| `runtime/review-telegram.env` | Separate bot mount `/run/secrets/review-telegram/config`: existing bot token/username, `SNS_REVIEW_BOT_DEDICATED=true`, `SNS_REVIEW_CHAT_ID=-1001234567890`, and ordinary `SNS_REVIEW_THREAD_ID=5`. Card route 42 comes from the three runtime views above. Preserve the callback cursor. |
| `image.env` | Only the two existing verified image pins. The `review-generate` service runs the fixed `card-news` job. |

`SNS_PUBLIC_MEDIA_BASE=https://sns.example.com` in
**`runtime/runtime.env` is sufficient**. Graph staging uses an explicit
publisher process value when present and otherwise reads the trusted
runtime file. No additional Compose environment entry is required.
The existing auth/media server must serve the shared `graph-stage` once
URLs at that origin;
no `deploy/` or `docker/` file is edited here. The selected generation
image still needs the Chromium, Bun WebView and Korean-font prerequisites
described above. Do not activate an image lacking those prerequisites.
No new environment keys or Compose service-command changes are required.
Deploy the rebuilt source/image to the existing `card-news` service and
restart its scheduler so the new minute tick replaces the old cron.
Deployment commands and image pins are maintained in `deploy/k3s/`; the frozen
Compose deployment is retired.

During a web/publisher restart, an unreachable public media route is a
pre-reservation wait, not a consumed approval. Each Graph preparation checks
the exact uncached slide bytes concurrently, each up to four times with 1, 3
and 6 second delays within its own 60 second budget, capped at 45 seconds per
fetch and 90 seconds for the whole check. A still-unavailable route saves a typed
`media_unavailable` wait in the approval's dispatch sidecar. The watcher wakes
at its saved deadline, including after restart: delays are 30, 60, 120 and
then 300 seconds, clipped to a total 15 minute deadline from the first
preflight attempt. At expiry it marks the selection handled and reports
`blocked: media_unavailable` through the existing configured card-topic
feedback. Every attempt rechecks approval, route, account, live identity,
slide bytes, provider holds, expiry and daily admission. Any reservation or
Graph dispatch remains nonrepeatable, including unknown results.

Old `handled` sidecars contain no failure reason and cannot prove that they
represent this media outage. They remain untouched; the owner must approve
a fresh candidate. New sidecars retain typed media-block reason, first
attempt time and attempt count, without provider IDs or publication evidence.
The plain operator `plan` refuses card-news with `carousel_requires_graph`
instead of describing only the cover. Operator `execute` uses the same full
Graph carousel path as callback approval; a card without ordered slides is
refused. Generation remains on demand through owner requests and the minute
request tick, without fixed time slots.

## Content and evidence contracts

`normalTheme: "card-news"` uses the existing `NormalDraft` store.
`ownerReview.slides` contains every image in order, including the cover
also stored in `ownerReview.media`. All ordered slide hashes enter the
content hash; existing single-image hashes and stored approvals retain
their old representation.

`card-news-trends.ts` fetches only
`https://trends.google.com/trending/rss?geo=KR`, once, with a 15-second
timeout, no redirects and a one-MiB UTF-8 response bound. Strict XML
parsing rejects duplicate required fields, malformed dates/traffic/URLs
and entity declarations. Only items published within the last 48 hours
and no more than ten minutes in the future are eligible.

The owner's latest instruction, "빼지마", permits **every topic category**:
politics, politicians, elections, policy, courts, diplomacy, real estate,
crime, accidents/disasters/deaths, health and finance all qualify.
Categories select tone and contribute an accessibility preference; the
picture uses actual article context. Unknown subjects use a general
category. Approximate traffic remains a later ranking tie-break and is
not printed as a news fact. Normalized `trend:` keys still
exclude previously used topics; source evidence must be Korean. An
English brand keyword can qualify when its actual source evidence is
Korean.

The generator excludes topics and near-identical article URLs/titles
used by **any card generated in the previous seven days**
(`CARD_TOPIC_REUSE_MS`, 48 hours until 2026-11-30), inclusive of the
boundary, regardless of pending, rejected, approved or expired
status. Owner 2026-11-30 ("다른부분도 분석해줘 지속적유지가능하게 . 반복안되게", five of six cards
in a week were politics): a category that both previous KST days published is
marked `recent-category:<category>` and ranks behind the others exactly like a
category already used today (`categoryCovered`); it is a preference, so the
card still posts when nothing else qualifies. The closing questions of the
three newest published cards reach the copy model as `recentClosings`, data
that tells it to ask in another form; no validator rejects on them, because a
rejected copy costs one of the day's few generation attempts. URL normalization ignores fragments, common tracking parameters
and `www`/`m` host prefixes while retaining article identity parameters.
Titles use normalized text and conservative containment/bigram similarity.
Both RSS discovery titles and enriched article titles are checked before
model/image work. Separately, two significant shared tokens (at least one
three characters long) with a single recent topic or article title flag a
continuing story, accounting for spacing variations. Fresh stories rank
first, but a grounded follow-up still qualifies when no fresh alternative
does. Owner-requested topics bypass the history-based preferences.
Selected URL/title evidence is persisted with each new
candidate; historical cards without it still contribute their saved topic.
If fewer fresh grounded topics exist, offer fewer candidates:
`no_action: no_qualifying_topic` plus existing `card_topic_decision`
diagnostics records the reason. Never repeat a topic to fill the quota.

The owner's "좀 쉬운주제선택" instruction adds a deterministic
accessibility preference. Familiar lifestyle, food, entertainment,
sports, culture and consumer-tech categories start at 40; other
categories start at 20. Everyday signals in the topic title and article
facts add 40: prices, shopping, food, transport, weather, holidays,
travel, everyday devices, health/safety notices and widely felt policy
changes such as benefits, minimum wages and pension notices.
Specialist corporate finance, stock tickers, earnings, governance,
heavy-industry/B2B technology and specialist terminology subtract 120
and mark the topic as `hard`. Pension funding and gas-turbine contracts
therefore rank below everyday news without banning finance or industry.

Discovery uses these preferences to allocate the existing bounded
article reads. Before writing any copy, the generator ranks the
available **grounded article bodies again**, so a simple RSS headline
cannot hide specialist underlying facts. There are still at most three
articles per topic, nine article requests overall and three copy attempts.
No category or hard topic is removed outright: a hard story remains a
fallback when easier grounded stories cannot produce valid copy.

Each stored candidate records its category and hard-group flag.
The KST calendar day's history includes rejected and pending candidates.
Within the same story-preference tier, non-specialist stories rank ahead
of hard ones, and unused categories ahead of repeated ones within each
group. Hard or repeated-category stories remain eligible when preferred
alternatives run out. Daily editorial
preferences reset at midnight independently of the seven-day topic exclusion.
Historical candidates without these fields use their stored topic and copy
as the available classification signals; their original records stay unchanged.

`card_topic_decision` explains an unselected qualified story with
`easier_preferred`, `category_variety_preferred`, or `story_variety_preferred`
where applicable.
These reasons describe this request's preference, not an exclusion from
future requests. Captions and slide bodies target a general reader:
plain words, one idea per slide, and no unexplained jargon or acronyms.
A necessary term may be explained only from the source; absent definitions
are never invented. Existing grounding for numbers, dates, names and
quotes remains unchanged.

Sports classification uses actual sports terms including badminton,
KBO/EPL/MLB, clubs, pitchers and tournament advancement. Bare "경기" and
"선수" no longer turn Gyeonggi rail reporting into sports. Former
subject-exclusion regexes are removed, so "급부상", "사고방식",
"회의원칙" and "진단서" cannot silently reject a topic.
Sports matches precede entertainment matches, so baseball, football and
professional-baseball championships remain **스포츠** when their
articles also mention a series, singer or celebration performance.

The reported 토스증권 health classification exposed two additional rules:
medical keywords had no word boundaries, and finance did not include
`증권`. Synthetic finance headlines reproduced health matches from
`신임상무` → `임상`, `전환자금` → `환자`, and metaphorical `건강한`.
Medical matching now uses complete nouns, grammatical particles and
explicit medical compounds; `증권` is finance evidence. Genuine
`임상시험`, `정신건강검진`, `치과`, `환자` and related terms still classify
as health. The exact triggering phrase in the parent's live article
was not available locally; the regression cases are labelled synthetic.

The public RSS diagnostic reproduced the earlier failure exactly:
신안산선 matched bare "경기"; 천위페이 had headline lengths 67/82/72
and no snippets, leaving zero facts below the 60-character limit.
백승호 stopped at the old "부상" match and also had only two short
headlines. 페드로 아빌라 had lengths 35/62/44, only two usable facts,
and no term recognized by the old sports classifier. These were not
trailing-ellipsis failures. The regression fixture preserves the ten
reported topic names, measured lengths and empty-snippet shape, with
explicitly synthetic article wording.

The owner's live-sample correction replaces headline selection with
article explanation. Every candidate reads up to three linked articles
in feed order, with at most nine article attempts in a run. RSS headlines
are discovery information only and cannot ground generated copy.
The reader extracts inert JSON-LD `Article`/`NewsArticle.articleBody`,
explicit article-body elements, `article` or `main` text, or publisher
OG/description text. Scripts, navigation, forms, hidden content and
advertising sidebars are removed before main-text extraction. JSON-LD
is parsed as bounded data; it is never executed. Each selected article
text is bounded to 16,000 characters, with at most 48 complete source
sentences of 12–1,200 characters across the top three articles.
At least three distinct sentences from article bodies of at least
80 characters are required before Carbon. Long text is never cut into
a factual claim.

A multi-word trend keyword is relevant to an article when its title or
accepted facts contain the significant tokens individually, ignoring
tokens shorter than two characters and generic words such as 새로, 나온,
현상황, 근황 and 관련; Google Trends keywords need every significant
token, while community-derived titles and full Google News headlines need
the larger of two and sixty percent of them, capped at the token count. A single-word keyword still
needs the whole word, and two distinct relevant accepted articles are
still required. When the accepted sentences exceed the 48-sentence cap,
the cap is shared across the three articles by trimming the largest
article first, so one long article cannot starve the distinct-article
evidence.

The owner's "카드뉴스기승전결", "같은사진하지말고", "다양한사진"
instructions require a declared four-act narrative, in exactly this order:
`기` (cover hook, one slide), `승` (background/development, one or two),
`전` (turning point/key insight, one or two), `결` (conclusion, one).
There must be five or six slides total, so the middle acts contain three
or four slides together. The model declares `act` on the hook, every body
slide and the takeaway; missing acts, wrong order and invalid counts fail.
The internal `role` still distinguishes cover/body/closing presentation.
Each `전` slide must cite at least one source fact not used in `승`;
rewording the development without new evidence cannot qualify.

Carbon explains who did what, the reported background, and what changed.
A reason for trending
must be explicit in the article; search traffic is not evidence of
causation. Bodies remain at most 60 characters for the existing layout.
Every authored field names one to three source-sentence IDs. Cover,
caption, takeaway and background evidence must also appear in body slides.
Unknown IDs, invented text, unsupported claims and extra fields fail
without replacement copy.

The fetcher requires HTTPS, refuses credentials/IP/private-network
destinations, resolves and pins a public IPv4 address, and permits at
most one redirect on the exact same origin. Each article has a shared
ten-second timeout and one-MiB HTML cap. No ambient proxy, cookies,
authorization, scripts or linked resources are used.

HTML entities are decoded once and source sentences remain separate.
The original outlet label is retained for credits. Host failure, missing body text or inadequate
remaining facts produce a typed diagnostic and advance to the next
candidate while the article budget remains. Thin evidence does not
consume a model attempt.

Topics are read Google Trends and Google News top stories first, then
community topics, each group in traffic order (a community demand ceiling of
20000 cannot push Trends topics past the evaluation window), at most three articles each, within a
24-read run budget for the eight highest-ranked topics, so early topics
cannot starve later ones. A topic never read because the budget or that limit ran
out is reported as `budget_exhausted` with 0 facts. A ready topic in an unused
non-hard category pauses further reads, which resume only if its copy is rejected.

### Google News top stories

The owner's 2026-11-19 "뉴스 구글뉴스 rss" adds Google News KR top stories
(`https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko`, one bounded GET, no
redirects or retries) as a third topic source, `google_news`, next to Google
Trends and community rankings (`fetchNewsTopics` in
`src/content/card-news-community.ts`). Each item's title
`<headline> - <publisher>` becomes the topic headline; its link and the
related coverage listed in the description (at most three articles per
story) are resolved through the same Google `batchexecute` resolver as
community searches, so community hosts, unsafe URLs and unresolvable links
are dropped. Items older than 48 hours, photo-gallery headlines (`[포토]`,
`포토뉴스`) and duplicate keys are skipped; the six highest stories are
read. Feed position is normalized to the same 20000 ceiling as community
ranks (`20000 / (1 + rank / 5)`), and stories merge by key and rank in the
Trends tier. RSS headlines are discovery only: the publisher pages supply
every fact, and the same evidence, relevance, neutrality, recent-topic and
photo-gallery gates apply as for Trends topics.

The owner's choice "뉴스 사진: 기사 내용으로 사진 생성(추천)" keeps card
photos generated from the article content. For a selected `google_news`
story whose publisher page has exactly one safe `og:image`, that image is
read once (no redirect, JPEG/PNG/WebP, 5 MiB cap) and shown to the vision
judge model (`SNS_CARD_JUDGE_MODEL`) with a request for one English
sentence describing place, objects, light and mood without people, names,
logos or text. A valid sentence (10-240 characters, no URL) joins the
background prompt context as `leadScene` data. The image URL and bytes are
never passed to the image generator and are not stored; no img2img or
copying takes place. Without an `og:image`, or when the read, the model
or validation fails, the background prompt is unchanged.

Numbers, date sequences and times match normalized source values and units;
quotations must match source text exactly after Unicode/whitespace/quote
normalization. Each body slide, cover hook, takeaway and caption must
declare an `entities` array containing the exact people, organization,
place and product names it uses (empty when none). Each declaration
must appear in that surface and its cited source text; missing/malformed
lists, duplicate declarations, unused names and unsupported names fail.
Latin-script tokens and the words immediately adjacent to a number are
checked independently, even if the model omitted them from `entities`.
Ordinary Korean words and phrases may freely paraphrase the article:
there is no general vocabulary whitelist or contiguous-phrase check.
Korean entity identification is the model's explicit schema obligation;
the validator checks declared names rather than claiming to recognize
every undeclared Korean proper noun. No rejected copy is replaced with
a fallback headline or caption.

Duplicate normalized titles, repeated main sentences, wholly reused
evidence and near-identical content-word sets are rejected. A body that
merely repeats its article headline is rejected too.

Carbon may return `skip: insufficient_facts`, but may not reject a
subject category. Within the three-call budget, an automatic topic
regenerates once after any rejected copy (owner 2026-11-21 "그냥 다 해",
after the day's only ready topic was dropped for one ungrounded name). For a
number or date failure, the retry asks for specific actions or changes from
the cited facts instead of quantities or dates; for an ungrounded name or
quotation it asks to keep only names written in the facts and to paraphrase
unquoted; other rejections name their code. The same grounding checks still
apply. A model skip or a rejected regeneration advances to the next
qualified topic. Only validated copy
reaches the per-slide Flow requests. Image failures follow the retry policy
below. A copy or background-judge chat that fails on a dropped connection,
HTTP 408/425/429/5xx or CLIProxyAPI's intermittent `unknown provider`
routing gap is requested once more after a 15-second pause bounded by the
same generation deadline (`CARD_CHAT_ATTEMPTS`, `CARD_CHAT_RETRY_MS`); every
other transport failure, and a second failure, stops with the typed
`card_copy_provider_failed` or `background_judge_failed` reason whose term is
the failure class. Each failed request logs `card_step_error` with its
`attempt`. The first automatic card of 2026-11-17, -18 and -19 failed as
`render_or_provider_failed` before #118 typed these steps, so the failing
step was not recorded, and `background_judge_failed` hit later slots on
2026-11-17 and -18. The closing slide credits exactly the selected outlets.

The model supplies a source-specific hook phrase, not just the trend name,
and chooses a curiosity question. These form exactly two large title
lines, each at most ten characters. A separate subtitle is one line of
at most 24 characters. Hook and subtitle can paraphrase their linked
article evidence under the same grounding checks as the body.

Body slides have numbered badges, titles of at most 22 characters and
at most three rendered body lines. Every slide has one model-selected
highlight of 2–18 characters. It must occur exactly in the displayed
title (cover/closing) or body (numbered slides); unmatched highlights
are rejected before image generation and again at rendering.

The ending shows a one-line takeaway of at most 16 characters, an
Eunji question and one source-credit line. Every ending CTA, including
save/together styles, ends with a question. News takeaways explain evidence
already used in the set. Source names remain code-derived;
credit lines are capped at 40 characters. Hashtags on slides are refused.

Captions are the **Threads post body**: two to four short lines, each
at most 60 characters, in Eunji's own **평이한 반말 대화체**, ending in
a concrete topic-specific 반말 question. Plain examples are
"공개했어.", "무게는 41g이야.", and "직접 써보고 싶지 않아?".
These are voice examples, not permission to invent facts.
Polite or formal caption sentence endings (`~요`, `~습니다`, `~세요`,
`~나요`, `~입니다`) fail validation and use the existing bounded topic
retry. Only verbatim quotations grounded in the cited source text are
exempt. The style validator does not apply to image-slide text.
Avoid cutesy phrasing, slang-heavy language, aggression or mockery.
Caption claims pass the
same source checks as every slide. Politics
and other sensitive subjects use a neutral question such as
"이 정책에서 어떤 점이 궁금해?". Text printed on the card images
(cover/dek, slide titles/bodies, takeaway and closing question) retains
consistent news-style **해요체**. The registers intentionally differ.
The model writes `takeaway.cta` as a topic-specific 해요체 question using
the takeaway's cited facts; the caption asks about that topic in 반말.
There is no fixed `save/discuss/together` question substitution.
"추가로 확인할 내용이 있나요?" and other generic closing prompts
are rejected rather than injected. Both surfaces retain grounding,
political neutrality, respectful tragic reporting and the no-advice rule.
Deaths/disasters use respectful language and
illustrations without depicting victims; jokes and emoji are excluded
from that set. The model's playful persona instruction is not used for
neutral/respectful news. Model-authored hooks, subtitles, headings and
takeaways reject evaluative or advisory wording such as "최악",
"잘했다", "심판해야", buy/sell commands and treatment instructions.
This is a wording guard, not a topic ban; medical and financial nouns
are allowed and all authored body wording is checked too. The copy prompt
states the same rule for every topic: report who announced, decided or said
what; no evaluation or obligation wording even inside direct quotations
(rephrase as "강조했어요"/"밝혔어요"); no "잘못" or "왜 ~했" questions, so
questions ask "무엇이"/"어떤". A `non_neutral_copy` rejection carries the
broken rule (`advice_or_opinion`, `leading_question`, `emoji`,
`disrespectful`) as its term, and an owner topic's regeneration names that
rule and repeats the neutral-reporting instruction without echoing the
rejected text (owner topic 한성숙 failed three identical regenerations on
2026-11-19). A feed keyword
can appear in a caption only when grounded in its selected source text;
related articles about another person cannot manufacture an unsupported
person/topic association. The
existing 500-character limit also remains. Explicit `tips` mode retains
its bounded 20-topic catalog and follows the same compact presentation
contract; repeated instructional "~하세요" wording is rejected.

CPA Gemini (`NANO_BANANA_IMAGE_MODEL`) generates a separate photograph for every
slide, including cover and conclusion. Each prompt includes that slide's
act, title, body/subtitle and question, plus the grounded topic setting.
The photographs deliberately vary composition (wide, close-up, top-down,
street, interior, object detail), lighting/time of day and color palette.
Each slide also reserves a different concrete focal subject and props,
and later prompts explicitly exclude previously assigned objects.
A baseball set uses stadium turnstiles, dugout furniture, one bat,
approach infrastructure, infield texture and spectator seating as
distinct subjects rather than repeating a glove and ball from new angles.
A market article keeps a market setting rather than unrelated books.
Images are illustrations with no people or identifiable faces, text,
logos or signs; they never claim to depict the actual event. Tragic
stories retain a quiet relevant setting without victims or reenactment.

A slide whose photograph is still judged unrelated after the allowed
regenerations gets one further attempt from a simplified literal prompt
built from its main subject noun. If that attempt is also unrelated or
duplicates another slide's photograph, the slide is rendered on the
renderer's designed photo-less panel instead of reusing or accepting a
photograph, and the card fails with `unrelated_background` when more
than two slides need this fallback. The cover (slide 1) never takes the
fallback: it is the feed thumbnail, so an unrelated or duplicate cover photo
fails the card with `unrelated_background` and the request is retried.
The affected slide numbers are recorded as `imageProvenance.photolessSlides`.

Sample quality (2026-11-19, owner "샘플다마음에안듬"):

- **News first.** An automatic topic whose copy is rejected for any reason is
  asked once more through the code-only hint path that owner topics use,
  inside the existing three-attempt cap (since 2026-11-21; earlier only number,
  evidence and caption rejections were). A model skip still moves to the next
  topic.
- **Photos.** Each slide prompt asks for a candid phone-style documentary photo
  (lived-in, uneven light, slight wear; no catalog, stock or 3D look) with its
  own light and palette from `SLIDE_PALETTES` instead of one shared grade. The
  copy prompt requires each `visualSubject` to come from that slide's facts and
  to change space, object and framing; the theme context may not repeat its
  props. The pHash distance and OCR checks are unchanged.
- **Layout.** Every news slide is one full-bleed photo with a dark scrim and the
  copy on the lower third: 36px labels, 50px body, 72px titles, 108px cover
  title, same structure on cover, body and closing slides. A photo-less inner
  slide renders a text-free editorial gradient panel (never exposing internal
  기/승/전/결 labels) in the same structure.
  `selectSlideVariant` still classifies slides but no longer moves the photo.
  Coupang deal cards keep their own layout.
- **Caption.** The Threads caption is 은지's plain 반말: one or two short lines
  (40 characters at most each), a blank line and one question (30 characters
  at most), no commas. Health or workplace news may carry one understated
  persona voice line without diagnosis, medication or treatment advice.

Before rendering, every accepted background is compared with all earlier
backgrounds. An identical SHA-256 or a luminance perceptual-hash Hamming
distance below **10** is a duplicate. The perceptual hash uses a normalized
32×32 image and the 63 low-frequency DCT coefficients excluding DC.
This catches byte changes/re-encoding as well as exact repeats. Bun
handles decoding and size limits; the hash reads only its fixed RGBA PNG.
Duplicates get a changed subject/composition instruction, with **two
regenerations total per set**. Normal cost is five or six Flow image requests;
duplicate-only regeneration can add at most two. Exhaustion returns
`background_duplicate` before rendering or persisting a candidate.

Background requests are sequential and spaced at least **15 seconds
after the preceding provider response**. HTTP 429 and structured quota
errors retry the **same slide and unchanged prompt**, without consuming
the duplicate-photo retry allowance. The shared image boundary preserves
`Retry-After` seconds or HTTP-date, millisecond retry headers,
`retry_after`/`retryAfter` seconds, explicit millisecond fields, and
Google `RetryInfo.retryDelay` durations. When multiple valid hints
exist, the longest is honored. Only a bounded 64 KiB error body is
inspected; raw provider bodies and credentials are never logged.
Missing or invalid hints use 30 seconds; even a zero hint retains
the 15-second pacing floor.

The card has a **25-minute monotonic budget starting at generation
entry**, so article/copy time does not reset the image allowance.
Model/article/provider requests are constrained by the remaining
deadline where dispatched, and the result is checked again after local
rendering. Individual delay calls are capped at **60 seconds**: a
longer provider hold is split into chunks, never shortened into an
early retry. A hold extending beyond the remaining budget consumes
only that remainder and returns `background_budget_exhausted` without
another provider call. Repeated rate limits stop at budget exhaustion.
Transient server errors, timeouts and invalid image output retry the same
slide with a fresh prompt variation seed. Policy, credential and explicit
non-retryable refusals stop. No partial
carousel or shared-photo/crop fallback is returned.

On the default CPA host, the default `NANO_BANANA_IMAGE_MODEL` (`DEFAULT_CARD_IMAGE_MODEL`) sends
`POST /v1beta/models/<NANO_BANANA_IMAGE_MODEL>:generateContent`. Each slide requests
one text-free editorial photograph with a `3:4` canvas at `2K`. The receipt records
`provider: "cpa"`, the exact model, scene, canvas, requested size and generation time.
One complete inline PNG or JPEG enters the existing pixel, relevance, duplicate and
text checks. The compositor crops the image to the cover or inner frame.

An explicit `FLOW_IMAGE_MODEL` uses the original Flow transport with its own
provenance and optional Flow media and project IDs. An explicit `gpt-image-*`
uses CPA's `/images/generations` and its size and quality downgrade ladder.
A failed request stays on the selected provider. Historical GPT and Flow receipts
remain valid for stored cards.

### Animation constraints

As checked on November 13, 2026, direct animated GIF is not a supported
card carousel format. Meta documents JPEG/PNG images and MOV/MP4 videos
for carousel children; its `gif_attachment` supports GIPHY only on
text-only posts, explicitly excluding carousels. Telegram
`sendMediaGroup` accepts photo/video/document/audio (and live photo)
items, not `InputMediaAnimation`; `sendAnimation` is a separate method.

An animated cover would require rendering frames and encoding a short
H.264 MP4, extending stored media/MIME and exact approval hashes to video,
staging and serving that file, creating/polling a Graph VIDEO child, and
validating mixed IMAGE/VIDEO publication receipts. Telegram would need
`InputMediaVideo` plus video-aware album receipts. The current image-only
byte checks, approval and uncertain-effect protection must remain intact.
This is a separate transport change, so PNG generation is not blocked and
GIF output is not silently flattened.

Official references:

- OpenAI image generation: `https://developers.openai.com/api/reference/resources/images/methods/generate`
- Meta Threads posts and media specifications: `https://developers.facebook.com/docs/threads/posts/`
- Telegram albums: `https://core.telegram.org/bots/api/methods/sendmediagroup.md`
- Telegram animations: `https://core.telegram.org/bots/api/methods/sendanimation.md`

Finite stderr progress uses exactly
`{"event":"card_background","index":1,"attempt":1,"waitedMs":0}`.
`index` and `attempt` are one-based; `waitedMs` is cumulative waiting
within the card. Long waits emit bounded chunk progress for the upcoming
attempt, which may never dispatch if the deadline expires. The event
contains no prompt, topic, credential or provider body. Tests inject a
monotonic clock and delay port, advancing logical time without real sleeps.

The renderer requires one distinct image for every slide and serves each
through its own private loopback URL. It no longer uses zoom/crop variants
of one image to manufacture diversity. Ordinary frame fitting remains.
One accent
from three curated palettes (`champagne`, `forest`, `navy`) is derived
deterministically from the normalized topic and shared by all rules,
numerals, highlights and labels in the set, with `--surface` and `--rule`
tokens verified for WCAG AA contrast against `--ink`, `--muted` and
`--accent`. Body text stays dark on light editorial paper or warm surface
cards; the cover keeps the upper ~58% of the photograph open and confines
its dark gradient scrim to the lower text block (`y >= 58%`), where
`coverContrastBackground` verifies WCAG AA contrast for headline, dek and
highlight against worst-case white. Each slide displays its slide number
and act once in the top masthead folio (`02 — 배경`), without repeating an
act label inside inner or closing panels. Inner slides
select deterministically from three layout variants (`figure-led`,
`photo-led`, `text-led`) based on slide role, grounded figures in that
slide's own text, and previous slide rhythm (never two `figure-led` slides
in a row; `photo-led` and `text-led` alternate so adjacent slides vary
composition while sharing one editorial grid). `figure-led` extracts the
first grounded numeric figure verbatim from the slide's own highlight,
title or body into a large serif numeral (`108px`) anchored by a horizontal
hairline rule, without inventing or
reformatting numbers. A won amount written across units (`4억 4610만원`),
with or without a space before its unit (`330만 원`), and an area with its
unit (`84㎡`) are each one figure, and an inline figure never wraps inside
itself. Korean typography uses `word-break: keep-all`,
`text-wrap: balance`/`pretty`, and non-breaking spaces before short
trailing words and dependent nouns to prevent single-word orphans.
There is no English template label. News footers identify the picture as
an illustration (`연출 이미지`).

The real browser fit check validates line counts as well as overlap:
two cover-title lines, one subtitle line, at most two body-title lines
and three body lines, and one line each for the closing takeaway, CTA
and credit (two lines allowed inside the closing CTA card). Overflow fails rather than silently shrinking or clipping.

As of November 29, 2026 (`feat/card-news-design-upgrade-20261129`), `compositor.ts`
additionally serves the sibling `Bold` face (`NanumBarunGothicBold.ttf` via `/sans-bold.ttf`)
for 2-weight typography (`400`/`700`, replacing `-webkit-text-stroke`), news slides
render live `figure-led` (`hero-stat`), `photo-led` (full-bleed scrim) and `text-led`
(warm-paper split) layouts with a pill category badge and elevated closing CTA card,
image generation/vision judging reject 2D illustrations/cartoons, and casual/neutral covers
default to story-specific questions (`cardCoverHook` -> `"specific_question"`).

The existing delivery reservation is saved before an album request.
All five or six newly generated images must have matching Telegram album receipts
before a separate reply anchor with approve/reject buttons is sent.
The anchor is necessary because Telegram media groups cannot carry
inline keyboards. An incomplete album or lost anchor remains uncertain;
it is never resent or made approvable through a manual relayed message.
Each stored slide retains its own background SHA-256 in `referenceSha256`.
The content/approval hash already binds all final image hashes in order;
replacing or reordering an interior slide invalidates approval even when
the cover and caption stay unchanged. New generation also refuses repeated
background references before saving. Existing stored carousel hashes and
approval records retain their representation and are not rewritten.

The approved publisher stages all approved bytes together behind the
existing random, expiring one-time media URLs. It reserves publication,
records each child container in order, creates the parent carousel, and
calls `threads_publish` once. A published receipt requires the exact
returned media ID, bound account/caption/time, carousel media type and
expected number of image children. A missing publish receipt remains
unresolved; carousel reconciliation never guesses from caption alone.
One-time stages are cleared on every exit.

## Verification

Tests cover the default Gemini request, its scene-bound receipt, and the explicit Flow and GPT transports. The November 13, 2026 CPA migration passed **352 card-news tests** and
**155 compatibility tests**. Root and card fixture TypeScript projects
both exited zero. The card suite covers mocked CPA base64 and URL output,
MIME/dimension/single-image rejection, 429 and transient recovery,
definitive refusal, deadline exhaustion without fallback, distinct
backgrounds, stored CPA/OpenAI provenance and exact approved publication.
Existing Flow photo compatibility remains green.

One authorized single-image probe of `gpt-image-2.5` returned HTTP 200
in 16.5 seconds: one `data` item containing `b64_json` and `generation_id`,
decoding to a `1024x1536` PNG. No second probe was needed. This single
success does not establish a lower rate limit, so pacing remains 15 seconds.
The model-only temporary environment was deleted after the probe.

The first hot-topic sample then timed out during Carbon copy generation,
before any background request. The shared writer had imposed its own
120-second cap despite receiving the card deadline. Card calls now pass
their supplied deadline signal directly to fetch; post/comment calls
retain the existing 120-second limit. A causal test checks signal identity
and verifies that only card calls avoid creating the extra timeout.

After that correction, the real hot-topic sample succeeded with
`SNS_CARD_IMAGE_MODEL=gpt-image-2.5`. Its six premium slides are
`/tmp/card-news-v14/01.png` through `/tmp/card-news-v14/06.png`, with
`caption.txt` alongside them. Every slide was visually inspected:
distinct photographs, readable Korean text, serif/sans hierarchy and
clear source/folio metadata, without clipping or overlap. The CLI's
actual compositor checks passed. The temporary model environment was
deleted and its absence confirmed by the shell trap. No social delivery,
publication, deployment or enablement occurred.

```sh
bun test --isolate --timeout 120000 ./tests/evidence/card-news
bun /usr/local/lib/node_modules/typescript/bin/tsc --project tsconfig.json --pretty false
bun /usr/local/lib/node_modules/typescript/bin/tsc --project tests/evidence/card-news/tsconfig.json --pretty false
```

The tests use real temporary stores and files, fixed clocks, mocked
model/Telegram/Graph boundaries and real local browser compositing.
No live provider publication or Telegram delivery is part of this suite.

Local evidence on November 12, 2026, using `bun`
1.4.2: the full card-news suite passed 33 tests; the subsequently added
late-window regression passed in a 32-test focused card/Graph run.
The broader affected review/content/Graph/HTTP/SQLite/scheduler selection
passed 403 tests. The scheduler was then checked again after the parent's
independent invitation-deadline change: 25 tests passed.
Root and `tests/evidence/card-news/tsconfig.json` TypeScript checks both
exited zero with the requested TypeScript compiler. All five local
placeholder-background sample PNGs were visually inspected: Korean
glyphs, wrapping, contrast and page indicators were readable without
clipping. This is local implementation evidence, not live provider,
Telegram, image-build or deployment proof.

The hot-topic/layout revision passed 67 tests in the full card-news run.
The final focused RSS/sample run passed 36 tests, including three
additional health/finance exclusion cases and the explicit tips-mode
assertion. Existing review/content compatibility suites passed 287 tests.
Both TypeScript projects exited zero. The five new synthetic samples
under `/tmp/card-news-sample-v2/` were visually inspected for a title-only
cover, different image crops, Korean-only template labels, readable text
and exact source credits. RSS, Carbon and Flow were mocked in these
tests; only the local compositor ran for real.

The v3 typography/content upgrade passed all 91 card-news tests and
155 existing original-copy/private-review compatibility tests. Root and
card-news fixture TypeScript checks both exited zero. All five
`/tmp/card-news-sample-v3/` PNGs were visually inspected: the two-line
hook, one-line subtitle, numbered badges, exact highlighted phrases,
shared accent and one-line takeaway/CTA/credits fit without clipping.
Tests also cover wrong highlights, ungrounded hooks/summaries, hashtags,
caption line counts and final questions, plus palette contrast.

The all-category/topic-recovery revision passed **135 card-news tests**
and **155 existing compatibility tests**, with root and fixture TypeScript
checks both exiting zero. Coverage includes the measured ten-topic feed
shape, Gyeonggi/급부상 false positives, political/real-estate admission,
neutral/respectful wording, NFKC-normalized laughter markers, HTTPS
metadata bounds and same-origin redirects, entity decoding, insufficient
evidence recovery, skip/grounding-error advancement, three-model/six-article
limits, and secret-free stderr diagnostics.

One public RSS diagnostic read established the recorded rejection causes.
Article metadata, Carbon, Flow and social-provider boundaries were mocked
in regressions; the local compositor ran for real. No live model/image
generation, Telegram/Threads call, deployment operation, runtime flag or service
activation was performed by this implementation task. Real article-host
availability and the parent's next live sample remain separately observable.
