# Coupang deal cards

The December 8, 2026 overhaul expands Coupang deals to electronics (up to 2,000,000 won via
`SNS_DEAL_ELECTRONICS_MAX_PRICE`) and bulk/essentials (`DEFAULT_DEAL_MIN_PRICE = 5,000`), uses dynamic context topic tags (`dealTopicTag`: `"전자기기"`, `"자취템"`, fallback `DEAL_TOPIC_TAG = "핫딜"`, with `"전자기기 핫딜"` / `"쿠팡 골드박스"` /
`"쿠팡 핫딜"` cover headings and high-reply `DEAL_CLOSING_QUESTIONS` / `DEAL_ELECTRONICS_CLOSING_QUESTIONS`), and expands automatic publication to up
to **three slots per KST day** (`DEAL_DAILY_CAP = 3`) starting scheduled collection at 11:59/15:59/19:59 KST and publishing from
12:00/16:00/20:00 KST inside the 12:00–01:00 KST `dealPostingWindow`.
Since December 17, 2026, discovery reads the public Arca and Quasarzone boards directly alongside Ruliweb,
Jirum-alarm and official Coupang Partners Goldbox. Algumon remains available by explicit selection.
For Goldbox items, `deal-confirm` checks `api.goldbox(channelId, { fresh: true })` first.
Zero-search official `bestcategories` (`1014`/`1013`/`1012`/`1015`/`1016`) and `coupangPL` catalogs (`loadPartnersCatalog`, 30m cache) reverse-match community hot deals locally before spending the 10-search/hour `api.search()` budget.
The owner removed Lowchart on December 10, 2026 ("로우차트는 빼버리고 다른컨텐츠"). Collection, `deal-confirm` and dispatch read no
third-party price page, and cards state Coupang's own price, delivery, the unit price and the
day the price was read instead of a Lowchart average, saving or price chart.
Current-day `deal-auto-<day>-s1|s2|s3` requests and their `-r1`, `-r2`, … retries qualify (legacy `deal-auto-<day>` IDs
remain accepted as slot 3), after the preview is sent in the card topic. The preview
has a reject button and no approve button. Rejection always wins.
The immutable `autoPublish` marker binds grant, request, content hash and
time; it never writes owner approval fields. Without the new grant, deals
still require exact approval on a sent preview. Manual `/deal` requests
remain approval-gated. `SNS_CARD_AUTO_PUBLISH` cannot authorize a deal. The existing
`card-news-tick` processes deal requests before normal card requests unless the separate deal lane marker exists.
`deal-tick` drains only the deal queue. The marker path is `SNS_DEAL_LANE_MARKER`,
default `/locks/deal-generate.enabled`; both lanes must see the same marker.
Unexpected generation failures retain the `deal_render_failed` reason. The tick
outcome and failed entry in `<dataDir>/deal-requests-<account>.json` also include
`diagnostic: { name, message }`. Only known class names and fixed messages or
error codes are retained; unknown messages, URLs, paths and stack traces are
not copied. Owner notices continue to use the reason only.
`/deal` and `/deal@<configured bot>` work only for configured owners in
the configured card topic.

The November 17, 2026 immediate owner instruction uses `bun src/review/review-cli.ts request-deal` to queue `deal-owner-<KST day>-N`; the minute tick uses the current collected batch and the existing deal grant publishes after a sent reject-only preview outside the posting window and card/deal spacing, retaining rejection, the three-deal daily cap, Partners disclosure, immutable marker, no owner approval fields and no replay of unresolved attempts.

Generation allows one active unattempted deal draft at a time per KST day (up to 3 slots; up to 9 candidates/day when
replacements occur).
An owner rejection stops refills for its slot/day; explicit owner
requests retain their replacement rules.
Publication allows up to three deals per KST day (`DEAL_DAILY_CAP = 3`). Published and unresolved attempts
count as publication reservations. Deal admission excludes news cards and
other originals in both directions.
Automatic deals publish inside `dealPostingWindow` (12:00 inclusive to 01:00 exclusive KST), dispatching slot 1 from
12:00 KST, slot 2 from 16:00 KST, and slot 3 from 20:00 KST (`dealSlotPublishWait`); if ready later, a slot publishes as
soon as possible the same KST day. Candidates expire at the next day's 01:00. Owner deal requests and
owner-approved deals stay immediate but share the three-deal cap. News cards
keep their separate one-publication cap with an 18:00 KST automatic start.
Non-immediate automatic deals stay at least one hour after any prior same-day deal attempt (`dealDealSpacing`), and
a deal and a news card stay at least one hour apart in either direction (`dealCardSpacing`),
including owner-approved cards and unresolved attempts.

Until 2026-12-10 the Graph publisher also reread each product's Lowchart page just before staging and kept the verdict
in `<dataDir>/deal-price-checks/<draft>.json`. That recheck is retired. The files stay readable, and a stored `changed`
verdict still blocks its draft as `deal_price_changed` for good (`dealPriceCheckGate`, read-only), so the generation gate
keeps treating that draft like a rejection.

**Fresh option and price checks (December 17, 2026).** The published price is the exact Partners sale price.
The board comparison tolerance only applies during discovery. New candidates need an item ID. Confirmation
requires the same product, item and any vendor item in the resolved link. Ambiguous prices or even one won
of movement in either direction invalidate the offer. If the precise option is missing from the available
responses the result is `not_listed`. An outage, exhausted budget or rate limit yields `unavailable`.

1. The existing `deal-confirm` worker checks for due drafts every minute, starting ten minutes before each slot
   or immediately for explicit owner requests. A routine refresh is due after five minutes. Empty turns do not
   call Partners. A preliminary passing check no older than ten minutes admits preparation only.
2. Once the final Graph container is ready, the publisher holding the account and publish locks writes
   `deal-final-price-request.json` atomically. The request identifies the draft, account, content hash and
   exact container with a one-use nonce. It carries no price or access key. This wakes the same confirm
   worker under `/state/deal-confirm.lock`. The worker loads the prepared draft and bypasses cached API results.
   Goldbox uses the channel's fresh list first. Searches use the stored listing query, then the cleaned name.
3. The publisher waits up to 45 seconds for a matching nonce in
   `deal-coupang-checks/<draft>.json`. The actual publish request requires verified readings for all products
   no older than 30 seconds, plus a fresh grant, account and admission check. Missing, stale, foreign or
   unavailable results stop publication and its affiliate reply. Only a pre-dispatch refusal can be recorded
   here. A submitted publication with unknown outcome remains unresolved and never replays.

The confirm worker keeps its existing `coupang-partners-confirm-api.json` budget and backoff. Before reservation
a changed offer allows another candidate from the same batch. Existing reservations remain in the daily cap.
A price checked at dispatch cannot guarantee future checkout prices or account-specific discounts.

When the owner deletes a published deal from Threads (2026-11-19, "오늘 다시 올려야지 .."), the publisher pod records it with
`bun src/content/publication-absence-cli.ts record-deleted --draft <id> --owner-user <owner id> --owner-text <text> --owner-at <ISO> [--execute]`.
The owner must be in `SNS_REVIEW_OWNER_ID`, the draft must be a published deal, and a fresh Graph read of its own
`graphDispatch.mediaId` must report not found (100/33); anything else refuses. Without `--execute` it only plans. The
immutable `ownerDeleted` record releases that deal from the daily publication cap and the generation gate (including
the three-draft ceiling and its done request), so a new owner or automatic deal can generate and publish the same day.
The draft stays published with every receipt, is never selected again, and card and original admission are unchanged.

A batch holds one to three products (`DEAL_MAX_PRODUCTS`, owner 2026-11-25 "상품 수: 1~3개 허용") while newly rendered cards focus on a single hero product (`DEAL_CARD_PRODUCTS = 1`, leaving two backups in the 3-item batch), and a card has
`dealSlideCount` = products + 2 slides: a cover, one slide per product and a closing slide (three for new single-hero cards; up to five for multi-item cards). The
first product in a new preview is the one named in the caption, cover and pinned comment.
For new single-product covers, the section label identifies `전자기기 핫딜`, `쿠팡 골드박스` or `쿠팡 핫딜`.
The product name sits above a large unit price. The pack and total stay together below it. The chip points to
the pinned comment and shows any verified delivery badges. When the unit is ambiguous, the total leads.
The product photo stays centered in `cover-photo-frame`. Historical multi-item cards keep their numbered grid.

`dealDisplayOffer` uses the exact item’s Partners row and a compatible stored search query for missing community
pack counts. It preserves the measure in a pack such as `111g × 32개` and prices it by piece. It accepts
explicit cans, bottles, rolls, counts and sheets per pack. A single food measure can use 100 g or 100 ml.
The amount is rounded to whole won, with `약` on non-integer results. Mixed sets, ambiguous counts and
device specifications cannot supply a piece price. Historical replies continue to use `dealUnitOffer`.
Each product slide centers its full photo inside `stage-image-wrap`, puts the product's verified pack/clean title first,
shows one focal Coupang price, Coupang's own delivery badges beside it (`로켓배송 · 무료배송` from Coupang's row, else `쿠팡 판매가`) and a facts
panel: `단가` when the option states its quantity, and `가격 기준` (`M월 D일`, the day Coupang's price was read). The
closing slide has the Partners disclosure, a `keep-all` recap (omitting `1` for single-hero cards) with each product's delivery and price, and a closing `cta`
("고정댓글에서 바로 확인해"). Owner 2026-12-10 ("뽐뿌핫딜 ㄴㄴ"): no card or caption names the community that surfaced a
deal (뽐뿌, 루리웹 ...); the stored `community` is evidence only.
New single-product captions use 은지's plain 반말. Line one gives the cleaned product name, available unit
price, pack and total once. Line two points to the pinned reply. A short practical consideration follows,
such as an even split of a verified pack, then a category-specific question. There are no first-person usage claims.
Affiliate URLs stay out of the caption. Before preview, `linkFirstDealReply` freezes the exact text as
`dealCandidate.pinnedReply`. The disclosure occupies line one, the exact URL line two, and the product and total
line three with unit price and delivery if space permits. Delivery and publication use the same content hash.
Previously previewed drafts and existing reply reservations retain their original formatting and bytes.
Owner 2026-11-26 ("고지 문구: '광고' 짧게+가격
첫줄"): the first non-empty caption line starts with the short label `광고` (`DEAL_CAPTION_LABEL`), followed on the same
line by 은지's hook; Coupang's Threads guidance accepts "광고" at the very start of the post. `captionDisclosureFirst`
refuses a caption carrying a Partners link whose first line starts neither with the label as its own word nor with
the full sentence; captions saved earlier open with the full `DEAL_DISCLOSURE` sentence and keep their bytes. The
pinned reply and the closing slide keep the full sentence. The deal carousel is created with context-matched Threads `topic_tag` via `dealTopicTag`:
`전자기기` for electronics, `자취템` for home/kitchen/living categories or families, and `핫딜` (`DEAL_TOPIC_TAG`) fallback for food/other deals so people who do
not follow the account can discover it in relevant topics, and `DEAL_CLOSING_QUESTIONS` / `DEAL_ELECTRONICS_CLOSING_QUESTIONS` invite natural Threads replies.
Only deal carousels send this topic tag.
Product slides draw no price chart (removed with Lowchart on 2026-12-10), and no third-party image is embedded.

Owner 2026-11-25 ("진짜특가를수집할수잇는구조로개선해줘", "폴센트: 발굴에서 빼기", "상품 수: 1~3개 허용") restructured deal
collection: a deal is a community hot-deal post that Coupang still sells at the posted price. Owner 2026-12-10
("로우차트는 빼버리고 다른컨텐츠") removed Lowchart entirely: no history read, no below-average, inflated-average or
essential-category rule, no saving statement and no price chart. Coupang's own Partners rows supply the price, the option
name, the delivery badges (`isRocket`, `isFreeShipping`) and, for Goldbox, the category (`categoryName`). Goldbox
categories outside `DEAL_COUPANG_CATEGORIES` (식품, 로켓프레시, 생활용품, 주방용품, 가전디지털, 뷰티, 홈인테리어,
가구/홈인테리어) drop as `selection/non_essential_category`, and `nonEssentialDealProduct` still drops clear non-essentials by
name unless they are electronics. Both run before any search on the post and again in `selectDealProducts` on Coupang's own
row name and category, where Lowchart's category gate used to sit (owner links exempt). Electronics are capped at `DEFAULT_ELECTRONICS_MAX_PRICE`
(2,000,000 won), others at `DEFAULT_DEAL_MAX_PRICE` (50,000 won), and community deals under `DEFAULT_DEAL_MIN_PRICE`
(5,000 won) drop. A known category decides electronics alone (a Goldbox `가전디지털` row, a stored Lowchart category);
`주방용품` and community deals fall back to `isElectronicsDealTitle`, which now also sets the cap, the ranking, the
non-essential exemption and the `전자기기 핫딜` cover. Hardware tokens count even glued to Hangul (`PS5프로`, `SSD외장하드`),
short abbreviations never do (`LG생활건강`, `TV홈쇼핑`, `PC방`, `WD-40`), and goods named after an appliance in the same
name segment (`마이크로화이바`, `건조기 시트`, `에어프라이어 종이호일`, `인덕션 스텐 냄비`, `후라이팬 인덕션 가능`,
`냉장고 바지`) or brand homonyms (`휴고보스`) are not electronics.
Products stored earlier keep their `priceHistory`, `originalPrice`, `discountRate` and `optionName` and stay valid; their
saved replies stay byte-bound, and an empty selection keeps the persisted reason `not_enough_historical_low`.

The collector defaults to `ruliweb,jirum,arca,quasarzone,goldbox`. The runtime file can set
`SNS_DEAL_SOURCE` to a comma-separated list of distinct sources from that set plus `algumon`, or to `owner` alone.
An explicit list is used as written. Unknown and retired sources (`fallcent`, `lowchart`) are refused.
A failed source only drops its own discovery. The run blocks on discovery when every active source fails.

Sources take turns. Posts older than 12 hours leave the pool before deduplication. At the same price, two exact items
match by product and item IDs, with conflicting vendor IDs kept separate. When either lacks an item ID, title similarity
must reach 0.8 (or both share an extracted alphanumeric model code and at least one other title word) and any cited product IDs must agree. The most specific citation wins. A duplicate community post can
contribute its hot signal. Goldbox rows remain available for local catalog matching even after a `duplicate_post` drop.
The 10-search budget counts actual Partners searches. Goldbox, best categories, Coupang PL and catalog matches are free.

- Arca and Quasarzone (`deal-direct.ts`) use `DEAL_UA`, one public listing per board, and at most six numbered
  post pages per listing. Each board shares a 15-second deadline. Each response is capped at 1 MiB. Only recent
  Coupang rows at or above the configured floor qualify for a post read. Posts from the last six hours go first,
  ordered by votes plus comments, then age. A score of 10 or higher marks a hot post.
  Arca uses the article options table and its original timestamp. Quasarzone uses the Coupang shop tab and joins
  the in-stock KRW offer to the dated discussion in JSON-LD by the exact post URL. The list and detail prices must
  agree. Board redirects and third-party purchase links are never followed. Only a direct Coupang product ID with
  an item ID survives. Tracking parameters are discarded. The official Partners row, generated link destination and
  fresh pre-publication check must match the item and any cited vendor item.
- Ruliweb (`deal-ruliweb.ts`): the hot-deal board's Coupang tab (`hotdeal_category=1`, open in robots.txt; search
  queries are not used). Live `[쿠팡]`/`[쿠팡와우]` rows (no `[종료]`) are ranked by recommendations + replies (`heat >= RULIWEB_HOT_HEAT` sets `hot: true`), and the
  top 8 post pages are read for the full title, the price (supporting `/price` fallback when `원`/`만` is omitted) and the Coupang product page cited as the source. Use the original `DiscussionForumPosting.datePublished` belonging to the exact board post to enforce the 12-hour cutoff.
  Edits and comments never refresh a post. A 403 or 429 on a detail page also stops further reads on that board.
- Jirum-alarm (`deal-jirum.ts`): merges `JIRUM_HOME` trending/hot/multi-community viral Coupang deals (`isHot`/`isRising`/`hotDealType`/`postedCommunityCount >= 2`) ahead of the `JIRUM_LIST` curation page (non-fatal if homepage lookup fails), filtering roundup/fragment titles (`JIRUM_NON_PRODUCT_TITLE`) and ordering `hot` then newer `postedAt` first; extracts direct Coupang URLs offline without fetching Jirum-alarm's affiliate short links, then reverse-matches the local catalog or links a same-title search result.
- Goldbox & official catalog (`deal-goldbox.ts`): official `GET .../products/goldbox` curated deals, `GET .../products/bestcategories/{categoryId}` (`1014`, `1013`, `1012`, `1015`, `1016`), and `GET .../products/coupangPL` (`30`-minute cache, `1`-hour 429 backoff). Each item supplies its exact `productId`/`itemId`/`vendorItemId`, `categoryName`, price, and CDN image directly without calling `api.search()`.
 Fallcent and Lowchart no longer discover
deals (owner 2026-11-25 "폴센트: 발굴에서 빼기"; `deal-fallcent.ts` and `deal-lowchart.ts` are deleted), and since
2026-12-10 Lowchart is not read at all (`deal-price-history.ts` is deleted).

When explicitly enabled, Algumon reads `ALGUMON_LIST` (using `ALGUMON_UA` with `redirect: "manual"`, while Jirum-alarm and Ruliweb keep `DEAL_UA`), interleaving base Coupang deals ahead of the secondary non-fatal `ALGUMON_HIGH_PRICE_LIST`
(`?keyword=쿠팡&minPrice=50000`) with deduplication. When Algumon redirects to an anti-bot `/n/challenge` gate, collection never bypasses or follows it and immediately sets a 6-hour `algumon_challenge_blocked` backoff (`httpStatus: 403`). Algumon
attributes are entity-decoded once. Its outbound interstitial and the
community pages behind it are never fetched. A candidate must supply a
direct Coupang product URL or an allowlisted Coupang short link that
resolves to one to establish source identity.

Before any Partners search, social posts older than 12 hours (`DEAL_COMMUNITY_MAX_AGE_MS`) drop as `stale_deal_post` (while posts aged 6–12h trail fresh posts via `DEAL_COMMUNITY_AGING_MS`), a post without a price drops as `deal_price_unknown`, below 5,000 won as `price_below_floor`,
and above the electronics/default cap as `price_above_cap`. Searches are bounded only by the API's hourly budget of 10 sent searches: a cached answer costs
nothing, and once the budget is spent each further uncached post drops as `partners_search_budget` without a request,
so posts that already failed earlier runs no longer crowd out newer ones. The run checks every post within that
budget instead of stopping at three. `selectDealProducts` takes up to three, normally ordering viral social hot deals (`communityHot`) first among social-sourced deals ahead of Goldbox catalog rows (Goldbox fills remaining/backup slots and scrape outages), and within each ordering non-electronics `DEAL_PREFERRED_PRICE` (15,000–50,000 won) and bulk packs first, then `DEAL_ELECTRONICS_PREFERRED_PRICE` (15,000–150,000 won) unless the same KST day already has an active electronics deal, then ordinary low-price items and mid-tier 150,000–500,000 won electronics, with slow-conversion large appliances, custom desktop PCs, and `>500,000` won electronics (`isSlowConversionDeal`) trailing. Pack-ambiguous consumables (`isPackAmbiguousConsumable`) trail explicit-pack consumables of comparable priority. Recent 3-day repeats of the same product family (`dealProductFamily`, including `bedding`, `storage_box`, `snack`, `oral_care`, `pantry_meal`, and broadened `detergent`/`tissue`/`beverage`/`ramen_noodle`/`heating`) or electronics brand (`dealElectronicsBrand`) rank last without dropping sole candidates, an intra-batch diversity pass avoids stacking overlapping families/brands inside the 3-item batch, equal ranks favor recognizable brands and repeat-purchase supplies via `dealBuyerPriority`, then keep discovery order, and the rest drop as
`selection/outside_top_three`. Products outside the preferred price bands keep their eligibility and still
fill the card when fewer than three qualify. The caption's closing question is picked by batch ID and category (`DEAL_FOOD_CLOSING_QUESTIONS`, `DEAL_LIVING_CLOSING_QUESTIONS`, `DEAL_ELECTRONICS_CLOSING_QUESTIONS`, or `DEAL_CLOSING_QUESTIONS`). Non-essential titles
(`nonEssentialDealProduct` -> `non_essential_title`, including kids/toddler utensils/books/characters/snacks, infant probiotics, apparel, makeup/facial skincare, polarizing niche canned foods, and bare option fragments while keeping everyday body/hair care), Goldbox/catalog categories outside `DEAL_COUPANG_CATEGORIES`
(`non_essential_category`) and recently cited/published products (`recently_used`, 7-day window) drop before any Partners search; search budget prioritizes viral social non-electronics bulk/`DEAL_PREFERRED_PRICE` and unsaturated non-slow electronics (`15,000–500,000` won, ordering `15,000–150,000` won and direct Coupang citations ahead of title-only posts) interleaved 1:1 ahead of ordinary items, slow-conversion large appliances, and 3-day family/brand repeats, keeping zero-search Goldbox rows out of the search budget interleave.
The Partners sale price must not exceed the posted community price by more than max(100 won, 1%), or the deal is gone
(`deal_price_gone`; an expired coupon or card price). Batch selection deduplicates by product ID. Incoming replies match the verified parent permalink to the account’s published deal carousel and read `verifiedOption`, `delivery` and `unitPrice` from `postedOffers`. They may direct readers to a link only after its bound reply receipt records a confirmed pin. A historical-low claim requires support in the original caption and the products’ (legacy) price history.

### Coupang Partners Open API

Owner 2026-11-19 ("브라우저 대신 키로하셈", "브라우저 은퇴"): the browser-based Partners path
is retired. `src/integrations/coupang-partners-api.ts` calls the official API at
`https://api-gateway.coupang.com` with an HMAC-SHA256 `CEA` Authorization header
(`signed-date` is `yyMMddTHHmmssZ` in GMT; the signature is the hex HMAC of
signed-date + method + path + exact query). `src/content/deal-partners.ts`
runs one candidate through it:

1. Identity: the source URL (owner link, Algumon product link);
   otherwise local zero-search official catalog reverse-match (`bestCategories`/`coupangPL`/`goldbox` when price and option match) or `GET .../products/search?keyword=&limit=10` by cleaned title
   (`partnersSearchKeyword`, stripping community tags, price/delivery parens, cashback promos, quantity multiplication `x`, noise words and extra parens).
   A social hot-deal post tries the zero-search catalog first and falls back to the Partners search only on a miss or ambiguity: the
   cleaned title first, then an immediate brand + model-code fallback (`extractModelCode`) for direct Coupang links with >=4 title words before deferring numeric product-ID lookups. The collector defers numeric product-ID lookups until all eligible titles have had
   a turn. Deferred matches keep their original candidate index and selection priority. Owner links with no title still use the ID immediately. Goldbox rows and owner links search only when their listing
   lacks a title, CDN photo or price. The query that listed the product is stored as `searchQuery` for `deal-confirm`.
   A cited ID accepts only results matching its `productId` and any cited
   `itemId`/`vendorItemId`; a post citing the product without its option ranks
   those options as a title-only listing would (the first listed option only when
   none matches). A title-only listing requires word similarity >= 0.8,
   or a price within tolerance and either word similarity >= 0.6, a strong
   ordered character match (same first word, explicit pack token, and at least
   85% of six or more title bigrams), or compact token coverage (>= 0.75 across >= 3 base words for SEO-stuffed Coupang titles). Results are ranked by word similarity,
   price closeness and matching thumbnail filename. Misses report `no_search_results` or
   `no_search_match`. The search price is the current sale price; there is no
   displayed-discount filter because the API reports no list price.
2. Option: explicit post quantities must match those the Partners row's own
   name states (`deal_option_mismatch`, accepting `캔`/`개`, `p`/`입`/`개입` inner-count equivalence, omitted inner counts when outer packs match, and safe partial omissions of count or measure with `complete: false`); a row naming no quantity (a percentage
   such as `100%` is none) neither confirms nor contradicts them (134 of 284 cached
   rows stated one on 2026-12-10), but a percentage both name must agree (a posted
   `70%` is not an `85%` row). Without a cited item or complete pack details,
   the price must match within tolerance without another option of the product or
   of the same name at that price (`deal_option_ambiguous`). An overpriced best
   title match never borrows a sibling option.
3. Link: `POST .../deeplink {coupangUrls:[<canonical product URL>]}` omits `subId` by default and includes it only when configured. The returned short URL must
   resolve through the existing four-hop allowlist to the same product, or
   drop as `link_destination_mismatch`. Owner links and cited items must also
   keep the same item. Partners links often open another option of the same
   product (2026-11-18); for a title-matched deal that option is taken only
   when the same search listed it on its own row (`deal_option_unverified`
   otherwise) with the posted pack (`deal_option_mismatch`), a current price
   within the posted tolerance (`deal_price_gone`) and, when its row does not
   state exactly the posted pack, the same single price match as the first match
   (`deal_option_ambiguous`). That row becomes the product and its price the sale
   price.

New products store no `originalPrice` or `discountRate` (the API reports no list price). Products stored before
2026-12-10 keep their Lowchart average as `originalPrice` with the derived `discountRate`, valid only together (a saving
under 0.5% rounds to 0 and stays valid). No product page is read, so no
`coupangBadge` is set; an Algumon label remains
community-attributed evidence. The seven-day reuse rule is unchanged.
Product photos accept only HTTPS Coupang CDN URLs. During collection a Partners
row's `ads-partners.coupang.com/image1/…` wrapper is requested once with redirects
disabled; only a 302 with an HTTPS `*.coupangcdn.com` Location is accepted and
stored. Failure drops as `partners_image_unresolved`. Card generation does not
follow redirects.

Every `no_action` and `collected` result carries `dropReasons`,
exact counts keyed `source/stage/reason`, next to `dropped` and `dropDetails`.

Rate limits: Coupang allows only about ten searches per hour per account
(`PARTNERS_SEARCH_HOURLY_LIMIT`). Each search is reserved in
`/data/coupang-partners-api.json` before it is sent, so the budget survives
process restarts and crashes; searches are cached by normalized keyword for six
hours and deeplinks by URL and sub ID for 24 hours. A 429 pauses that endpoint
durably (search at least one hour, deeplink at least ten minutes, longer when
`Retry-After` asks) and is never retried inside a run. A spent budget, a pause,
an outage or a provider refusal drops only that candidate with a closed reason
(`partners_search_budget`, `partners_rate_limited`, `partners_unavailable`,
`partners_rejected`, `partners_response_invalid`). Rejected keys
(`partners_auth_failed`), an unreadable state file (`partners_state_invalid`)
or absent keys (`partners_credentials_missing`, checked before any discovery
request) block the run. Raw provider messages never leave the client.

### December 17, 2026 through January 13, 2027 product selection trial

Only automatic slot 2 participates. `dealPriorityArm` alternates `focus` and `standard` by KST date for 28 days,
with two of each weekday per arm. All slots use the same card and reply format. Standard ordering favors
familiar brands and replenishable product families on ties. On focus days, those signals precede popularity in
the preferred price and bulk tiers at search and final selection. The brand list is an editorial heuristic.
Owner links are excluded. The three-day cooldown, electronics saturation, source priority, eligibility, price
confirmation, approval, rejection, daily caps and posting windows still apply. The assigned arm stays with
the batch through a price replacement and becomes part of the exact automatic candidate hash.
Standard ordering resumes on January 14 without a settings change.

During scheduled Graph collection, `deal-priority-observations-<account>.json` keeps the first complete pair of
views and clicks from 24 hours inclusive to 30 hours exclusive after a 16:00–16:59 KST publication.
The existing seven-day capture supplies both counts. A matched URL must be unique across posting history.
The per-account file contains counts, times, post IDs, arms and receipt digests. Only the existing growth
worker writes it under `growth.lock`. Deleted posts, mismatched or changed pins and reused links leave the
comparison. Missing click counts are excluded and a reported zero counts. The daily report pools clicks divided
by views per arm through January 15. These are descriptive results with different products, traffic and possibly
few clicks. They cannot isolate the effect of moving the link or establish the best posting hour.

The separate December 1–4 headline trial ended early. Its stored variants and observations retain their original
meaning and publication-to-observation click windows. Orders and commissions remain channel-level metrics.

### December 17 through December 30, 2026 format trial (`text` vs `card`)

Automatic slots 1 (12:00 KST) and 3 (20:00 KST) participate for 14 days (two balanced weeks across weekdays and
both slots); slot 2 (16:00 KST) stays untouched for the separate selection trial, and manual/owner deals remain
carousel cards. `dealFormatArm` alternates `(slot 1 = card, slot 3 = text)` on even trial days and
`(slot 1 = text, slot 3 = card)` on odd trial days, reverting automatically to `undefined` (carousel) on December 31.
On `text` arm slots, generation skips card rendering (`dealTextCopy`, `media: null`, `slides: undefined`), sends a
reject-only text preview in the card topic, binds `dealCandidate.formatArm` and `pinnedReply` into the content hash,
requires both the preliminary and just-in-time price checks, publishes `media_type=TEXT` with `dealTopicTag`, and
posts and pins the exact same `linkFirstDealReply` comment. On `card` arm slots, the standard carousel renders and
records `formatArm: "card"`.

During scheduled Graph collection, `deal-format-observations-<account>.json` keeps the first complete
views/clicks/audienceReplies measurement from 24 hours inclusive to 30 hours exclusive after a 12:00–12:59 or
20:00–20:59 KST publication, enforcing matching `TEXT` vs `CAROUSEL_ALBUM` receipts and unique pinned URLs under
`growth.lock`. The daily report pools per-arm CTR and median views through January 1, 2027.

Reports (read-only): the `deal-revenue` job (15:41 KST, retries 17:41/21:41, `/state/growth.lock`, container
`deal-revenue` in `sns-growth-collect`, which alone there receives the Secret) runs `src/growth/deal-revenue.ts collect`.
It signs `GET .../reports/{clicks,orders,cancels,commission}?startDate=&endDate=` (`yyyyMMdd`, the trailing seven KST days
ending yesterday; ranges over 30 days are refused before sending) and stores per-day values in
`/data/deal-revenue-<account>.json` (source `coupang-partners-report`). Shapes observed live on 2026-11-21: `clicks` sums
`click` and `commission` sums `commission` per date; `orders` and `cancels` rows are single order lines, so their value is
the count of distinct `orderId`s per date. Any other shape is `partners_response_invalid` and stores nothing for that kind. Order-line
reports list only days with an order, so every day of an answered `orders`/`cancels` range without a row is stored as 0;
a day or metric without a row of the other reports stays absent, never 0. By default the run makes only the four account-wide requests.
When a channel is configured, the run then repeats `clicks`, `orders` and `commission` with `subId` in the signed query (seven requests at most).
The scoped figures use the same missing-vs-zero rules and are stored in each day's optional `deal` object. The first successful
channel collection starts with yesterday (KST) and records it as `channel.since`; changing the ID starts a new range.
Historical `deal` objects before that range are preserved. A 429 pauses reports for at least one hour in its own state file
`/data/coupang-partners-report-api.json`, so this job never shares a writer with the publish-locked collector. The
daily performance message has a Partners block after a blank line: `쿠팡 파트너스 어제(MM-DD): 클릭 · 주문 N건 · 취소 N건 · 수수료 N원`
(`미수집` per missing value). Weekly totals show each partially collected metric's measured days out of its eligible days.
The two `특가 채널` lines appear only with stored channel metadata and count days on or after `channel.since`;
legacy figures from the unregistered channel are not shown.
Deal-link clicks are measured separately using the Threads `clicks` insight's per-link counts.
The block keeps the account-wide `특가 링크 클릭(스레드 집계) 최근 7일: N회` total for `link.coupang.com` links.
`특가 고정댓글 CTR` uses a separate matched set. A post must be at least 24 hours old, published in the same
seven-day Graph window, and match the account, post ID, permalink, publication time and pinned reply receipt.
Every affiliate URL must be unique and have an explicit click count at that capture. Multi-product posts contribute their
combined clicks and their views once. The report omits the rate if there are no matched views.
While both formats appear, a second line isolates the new link placement with the same matching criteria.
The block adds `특가 수집 소스 주의` if the latest two `deal-collection-<account>.json` entries show consecutive discovery failures (`algumon_challenge_blocked`, `*_unavailable`, `*_layout_changed`, `source_response_too_large`, `source_backoff`).
`src/growth/deal-performance.ts` aggregates published, not owner-deleted deal posts' Graph views, likes, replies and reposts per KST
publication day from the same receipt-plus-observation join as card performance (posts under 24 hours old and absent counts are
skipped, never 0) and joins that day's Partners row. The block then ends with a `특가 글 조회 MM-DD: N회` line for the newest mature
deal post; with no mature deal post it adds nothing. No new message or topic.
After Partners, the same message adds `글 끝맺음 최근 7일` for posts with text across the seven completed KST days and `카드 분야 최근 7일` only when a matching published card draft supplies a category.

The alternate owner source is a JSON array of Coupang product/short URLs,
stored under the shared data directory. It uses the same API checks. An owner
link names no title, so its own Partners row is searched by numeric product ID; when
that query answers Partners' popular list instead (2026-11-25 live), the link drops as
`no_search_match` rather than linking another product.
Collection results report per-source discovered, qualified, selected and dropped
counts and note sources skipped by a limit or because the batch is already full.
Results with drops include both per-stage `dropped` counts and
`dropDetails` with the source, stage, reason, and known numeric Coupang IDs
or input position. Diagnostic output omits input URLs and tracking parameters.
There are no undocumented private JSON endpoint calls.

The collector reserves `deal-<KST day>-<number>` and uses
that batch ID only for local draft/link association; it is never a subId.
On 2026-11-27, `sns-deal` was removed from new deeplinks and the channel-specific reports: Coupang excludes unregistered
channel IDs from settlement, and links created with that unregistered ID from 2026-11-20 had Threads clicks but no Partners click rows.
To enable separation, first register the channel ID in the Partners dashboard, then set the same `SNS_DEAL_CHANNEL_ID`
in the process environment of `sns-deal-collect` and `sns-growth-collect` (the `deal-revenue` container), not in `runtime.env`.
Since 2026-11-30 both workloads set `demo001` (example; live channel ID is secret-injected) (`deploy/k3s/deal-collect.yaml`, `deploy/k3s/workers.yaml`): the Partners
dashboard's channel selector lists it next to the default, and the account's November reports under that ID were empty
while the account as a whole had 48 clicks, 13 orders and 7,981 won, so it carries only the deal links. Adding another
ID needs the owner's identity verification on the dashboard's profile page. Never set an ID the selector does not list. IDs must match `^[A-Za-z0-9_-]{1,50}$`; malformed values block collection before any
request with `partners_sub_id_invalid`. New products record `channelId` only when configured; existing drafts and batches keep their links and IDs.

`addtag` in report click rows (400, 460, 200) is not produced by this code:
the collector never sets `addtag`, `ctag` or `lptag`. The deeplink API returns
an opaque `link.coupang.com` short URL whose tags Coupang assigns server-side
(`ctag` equals the product ID). The 400/460 split could not be tied to a
code path, so treat 460 as unexplained. Under the account lock, the collector
atomically writes `deal-candidates-<account>.json`. Generation reads only
that file and refuses observations older than six hours. It excludes
products in every stored deal candidate from the previous seven days,
including rejected candidates. One to three qualifying products make a batch;
with none the outcome is `not_enough_historical_low`.

Generation marks the batch consumed with its exact draft ID before
writing the draft. An interrupted consumed batch is never replayed.
The selected product, exact pinned comment, optional trial arm and supporting evidence enter the existing approval
content hash. The shared draft store remains the only draft authority.

After a verified carousel receipt is saved, publication reserves one
Graph text reply in `deal-replies/<draft>.json`, then sends every
affiliate link (one to three) in that one reply. The reply's first line is the exact
`DEAL_DISCLOSURE` sentence (owner/Partners rule: disclosure in the same post
as the link); `disclosureFirst` refuses (`blocked`, nothing sent) any text
containing `link.coupang.com` that does not start with it; the short `광고`
label is accepted only for the caption. The caption label and
last-slide disclosure stay. A receipt requires the exact returned
reply ID, account, body, parent and timestamp. Uncertain attempts never
submit again. A saved ID permits only read-only receipt recovery.
Publication feedback includes the separate link-comment outcome.

Once that reply is confirmed, the publisher pins it to its parent with the
authenticated web mutation `useTHPinReplyMutationPinMutation`
(`doc_id=35549034021410458`, `variables={post_id: <reply ID>}`).
The existing `deal-replies/<draft>.json` record reserves the independent
`pin` intent before dispatch and retains `pinned`, `refused`, `deferred` or `unknown`.
A pin failure leaves the carousel and verified reply published.
The settled publication path also handles older published replies without
a pin intent. An uncertain pin attempt never dispatches again, including a
process exit after reservation; an exact account-bound read of
`text_post_app_info.pinned_post_info.is_pinned_to_parent_post` may settle an unknown attempt
(the old flat field remains a fallback). Already pinned
replies need no mutation.
The mutation's aliased `data` field (or its unaliased
`xdt_api__v1__text_feed__pin_post_to_parent_post` field) confirms success only
when `pinned_post_info.is_pinned_to_parent_post` is true. A bare `status=ok`
does not prove pinning; absent pin metadata remains unknown.

Only an explicit pin mutation `status=fail` is a permanent `refused` outcome,
with a reason bounded to 256 characters. Invalid reply IDs or failed fresh
identity checks are `not_sent`; known HTTP failures are `no_effect`.
Both persist as `deferred` with a reason, attempt count and retry deadline:
the later of the provider deadline and thirty minutes after the outcome.
At most five mutation attempts run; a Threads rate-limit wait (`rate_limited`
or `*_rate_limit`, such as `web_identity_rate_limit`) sent nothing that could
pin, so it spends none of them and its reply keeps retrying at the provider
deadline inside the 72-hour recovery window (2026-11-25: a five-hour identity
wait exhausted a reply). Exhausted records get only readback,
even before their old retry deadline. A true pin read settles them to pinned;
false or unavailable evidence leaves them deferred without another mutation.
The persisted `lastCheckedAt` reserves each exhausted check before client setup
and limits it to once per hour. Network or uncertain effects remain readback-only.
Legacy `refused` records without a reason get one readback first; an already
pinned reply settles immediately, otherwise one fresh reserved attempt records
the corrected outcome. A crash during that attempt cannot repeat it.

The credentialed `approved-post` watcher also scans on startup and on wake,
at most once every ten minutes, independently of both automatic publication
grants. It selects up to three Eunji deals published within the last 72 hours,
oldest publication first, whose affiliate reply is already `published` and
has no `pin` field, has a due deferred pin with fewer than five attempts or a rate-limit wait,
has an exhausted deferred pin with no check in the last hour,
or has a legacy reasonless refusal. A ten-minute wake remains active when both grants are off.
Handled approval sidecars do not suppress this recovery. Each recovery child
runs under the same shared `publish.lock`, then rechecks eligibility under
the account lock and enters the existing settled Graph path. Runtime binding,
deal enablement, any applicable saved automatic deal grant, Graph/web holds
and identity checks still apply. The child logs one `deal_reply_pin_outcome`
with the durable pin status and reason. It never creates another reply.
Existing pinned, reasoned refusals, recently checked exhausted deferred, reserved and unknown pin records are excluded;
the existing explicit settled recovery retains readback-only handling for
reserved and unknown attempts.

The API publisher loads the protected session from the trusted runtime's
`SNS_WEB_SESSION_PATH`, default `/state/web-session-eunji.json`, through
the existing session loader and HTTP web client. Its `/state` mount is
the state PVC's `runtime` directory, shared with session refresh workers;
the publisher needs no browser SDK. The session must be a regular,
non-symlink file with no group/other permissions and match the independently
bound `SNS_BROWSER_ACCOUNT_ID` and Threads username. Fresh web viewer
proof gates the mutation. Existing publication pauses and Graph holds
still gate the reply path; web provider holds independently defer pinning,
and pin rate limits extend the existing web/shared hold deadlines.
Missing or expired sessions defer pinning without changing reply evidence.

## Required configuration (not applied)

Set these in the trusted collector, private generation, sanitized button,
and credentialed publisher runtime views, preserving their existing
account, owner, chat and card-topic bindings:

```text
SNS_DEAL_ENABLED=true
SNS_CARD_REVIEW_THREAD_ID=<existing card topic>
```

Set `SNS_DEAL_DAILY=true` in the private generation runtime for daily supply. The scheduler also requires
the publisher's matching account projection to show an enabled deal plan. The generator rechecks the plan
before reserving delivery. A withdrawn plan leaves a private record with no preview or resend.
It defaults off. Inside each active `DEAL_AUTO_SLOTS` window (11:00/15:00/19:00 KST, through 23:30 KST) a request needs an
available batch observed at or after the active slot's collection hour (`11:00`, `15:00`, or `19:00`) that day, no more
than six hours old and not in the future (`freshSlotDealBatch`). Until an eligible draft exists for that slot, the queue
retries at least 30 minutes apart. An owner rejection stops refills; a publication attempt stops only its slot (until the
3/day cap is reached). Missing, consumed or stale batches leave the request unreserved
so a later successful collection can supply it.
An unattempted automatic deal that was nevertheless built from an earlier
day's batch (`dealCarriedOver`) is never dispatched automatically and is
replaceable by a fresh same-day evening batch, as is an unattempted deal
whose price change was confirmed.
When a Coupang check (`price_mismatch` or `not_listed` products) or a stored
pre-2026-12-10 Lowchart dispatch recheck (its listed products) blocks a draft, the batch that draft consumed is
read as available again without those products (`readReplacementDealBatch`).
It keeps its batch id and observation time, so the evening and six-hour rules
still apply. The next minute tick queues the replacement `-rN` at once,
without the 30-minute retry spacing, and the blocked draft's products do not
count as `recently_used`. With no product left, the batch stays consumed and
the next refill supplies the replacement (2026-11-24: block 19:50, replacement
from the 21:08 refill).
Owner deal requests keep their behaviour.
Set `SNS_DEAL_AUTO_PUBLISH=true` separately in the credentialed publisher's
`/state/runtime.env`. Ambient values can only disable either setting.
Adding `SNS_DEAL_PUBLISH_NOW=<KST day>` to that same file (owner 2026-11-20,
"오늘 묶음만 지금") sends that day's automatic deal at once, like an owner
deal, without the slot start or card/deal spacing; the daily cap, preview,
rejection and no-replay rules still apply and the value lapses with its day.
The publisher projects only account and enabled state into the existing
shared preview-policy file; the generator needs no publishing grant or
Threads credentials. Restart the watcher after first enabling the grant.
Without the marker, the existing minute `card-news-tick` drains deals. With the marker,
the separately locked minute `deal-generate` job invokes `deal-tick`.
Retain the existing Korean fonts, public media route and Graph token in
their current respective workers. The private generator needs no Partners
or browser credentials.

The default collector settings are shown below. Leaving `SNS_DEAL_SOURCE` unset uses these sources.
To pause both direct boards, set `SNS_DEAL_SOURCE=ruliweb,jirum,goldbox` in the collector runtime file.
Keep the updated readers for any existing direct-board batches and drafts.

```text
SNS_DEAL_SOURCE=ruliweb,jirum,arca,quasarzone,goldbox
SNS_DATA_DIR=/data
```

The collector also requires `COUPANG_PARTNERS_ACCESS_KEY` and
`COUPANG_PARTNERS_SECRET_KEY` as process environment only from the operator-created k3s Secret
`coupang-partners-api` (see `deploy/k3s/README.md`). Never put the keys in
`runtime.env`, Git, a ConfigMap or logs.

For an owner list, use `SNS_DEAL_SOURCE=owner` and
`SNS_DEAL_LINK_FILE=/data/deal-links.json`. Example content:

```json
["https://www.coupang.com/vp/products/123456789"]
```

At least one confirmed product is needed. Never copy the Threads token
into the private generator.

An operator can run the collector in the scheduler container of `sns-deal-collect-0`.

```sh
bun src/runtime/publish-queue-cli.ts /state/publish.lock - \
  bun src/content/deal-collect-cli.ts run
```

For an immediate owner request, the operator uses the same command with
`run --now`. This lifts the shared 25-minute spacing check and reserves a new interval before the first request.
A 403 or 429 still pauses only that community source for six hours, including across restarts and manual runs.
The command collects candidates without queuing or publishing a card.

Queue waiting does not consume the collector’s 900-second execution budget. The shared flock is mandatory; it also makes the collector the single writer
of the Partners collection budget file. A failed request still consumes the reserved interval.
Missing Partners keys and owner source runs leave the collection clock unchanged. A stored `lowchartAttemptedAt` or `fallcentAttemptedAt` from the retired sources is
still read and validated, then dropped on the next write. Owner runs advance only the batch sequence,
preserving unique local batch IDs. A scheduled `collection_hourly_limit` or
`not_enough_historical_low` result exits 2 so the scheduler can retry the slot.

Queue acquisition waits at most 10 seconds; settlement and completed-draft saves
wait up to 60 seconds. A claim records `claimedAt` and expires after 45 minutes
only if no draft bears its request ID. Old claims use their request timestamp.
Expiry sends one notice in the configured card topic. Automatic retries retain
`deal-auto-<day>-s<slot>` for attempt one, then use `-r1`, `-r2`, `-r3`, …, with unchanged automatic
window and spacing rules (legacy `deal-auto-<day>` maps to slot 3). Owner retries use a fresh owner request number.
Pending requests expire after 30 minutes with a topic notice. Stored drafts,
uncertain previews, consumed batches and unresolved publication attempts never
authorize replay.

Dispatch derives posting-window and card/deal spacing deadlines from current
policy on every scan. Only provider waits and the existing bounded media retry
persist with a reason; old reasonless sidecars are re-evaluated and rewritten.
Generation failures log bounded, redacted `generation_error` events with stage,
error name and message.

## Scheduled supply (repository configuration; activation not applied)

`JOBS["deal-collect"]` starts at 11:59, 15:59 and 19:59 KST. This puts the collection ticket ahead of jobs
scheduled on the hour. Every scheduled turn uses `run --refill`, preserving an existing preview or usable
batch in that slot. A failure or deferral can retry at 12:25, 16:25 and 20:25. Refills run at 30-minute
intervals from 12:29 through 13:59, 16:29 through 17:59 and 20:29 through 23:29. The existing 25-minute
spacing and source cooldowns still apply. Comments, collection and exact deal publication are priority
tickets. They share the same publish lock, retain their own ordering and never interrupt its current holder.
An exact publication selection cannot coalesce with another draft.
At 12, 16 and 20 KST, the first invitations, follower and exchange jobs start at minutes 03, 04 and 05
respectively. This leaves the opening minutes for preview and publication. The number of daily opportunities
and the every-minute inbound comment schedule stay unchanged. Work already holding the lock finishes first.

`deploy/k3s/deal-collect.yaml` declares `sns-deal-collect` on the API
worker image; it no longer needs a browser:

| Field | Value |
| --- | --- |
| metadata.name and every component selector/label | `sns-deal-collect` |
| kind | `StatefulSet`; its pod is `sns-deal-collect-0` |
| spec.replicas | `0` |
| scheduler command | `["bun", "src/runtime/scheduler.ts", "deal-collect"]` |
| scheduler image, gate image | Existing `worker` image pin authority |
| scheduler envFrom | Existing `worker-env` |
| scheduler env | `COUPANG_PARTNERS_ACCESS_KEY`, `COUPANG_PARTNERS_SECRET_KEY` via `secretKeyRef` to Secret `coupang-partners-api` |
| DevTools client label, relay | None |
| mounts | Shared PVC `data` at `/data`, `runtime` at `/state`, tmp and seal |
| node, security and drain policy | Unchanged |

The resource is included in kustomization. The existing Argo CD rule
ignores replicas for every StatefulSet, including this one. It stays at zero
in Git; the operator activates one replica after creating the Secret. Do not
scale above one. Image pins, production runtime
files and cluster state were not changed.
