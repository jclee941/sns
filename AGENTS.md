# PROJECT KNOWLEDGE BASE

**Updated:** 2026-12-10 · **Branch:** main

## OVERVIEW
Bun-native TypeScript Threads automation with private persona previews, owner-approved publishing, reciprocity adapters, and source-labelled growth measurements. K3s (namespace `sns`, Argo CD from `deploy/k3s/`) isolates API publication workers from native-API engagement workers using the persistent session browser, with durable node state. NAS Compose was retired on 2026-11-13.

## Code Review Rules

For automated PR reviews, focus on P0/P1 correctness, safety invariants, backward compatibility, security, and operational risks; skip style/formatting nits. Write each finding in Korean, cite the changed line, and explain trigger and impact.

- **Publication authority & isolation:** Trace every publication to exact owner-approved content (bound by content hash, media bytes, and route) or a content-bound automatic grant enabled in the trusted publisher runtime file (ambient env may only restrict). Verify owner rejections, daily-life pause, and Jieun-off still block dispatch, and publishing accounts match grants without conflating Graph app IDs and browser web IDs.
- **Uncertain effects & holds:** Check retries, restarts, and reconciliation after provider timeouts or ambiguous responses (publications, engagement, notices, token refreshes). Reserve each attempt durably before dispatch, keep unknown effects unresolved instead of replaying or converting them to pre-dispatch refusals, reconcile only from fresh exact provider readback, and honor account/operation provider holds—never clearing a hold because credentials refreshed, login succeeded, or another transport worked.
- **Concurrent KST admission & locks:** Check workers racing for the last slot under shared KST daily caps. Perform admission checks and durable reservations under the shared publish or account lock before dispatch, counting existing publications, historical scheduled/uncertain records, and outstanding reservations for that KST day. Never reclaim stale locks by age alone.
- **Persisted state compatibility:** Keep `/var/lib/sns-k3s` drafts, journals, receipts, and scheduler records (legacy, retired, quarantined, historical) readable and intact. Confirmed states, reply texts, permalinks, and approval/`autoPublish` hashes never move backward, reset, or silently change.
- **Credentials & private boundaries:** Never leak secrets or private state into Git, ConfigMaps, Docker contexts, logs, or errors. Keep Threads credentials, web sessions, and holds in node `/state/runtime.env` (never K8s Secrets); keep private generators free of Threads credentials; inject Partners and public-data keys via K8s Secrets env vars; preserve unrelated keys with `0600` on writes; never expose private assets via HTTP.

## STRUCTURE
```text
sns/
|- src/              # Contracts, lock map; own AGENTS.md in content/ review/ engagement/ integrations/ runtime/
|  `- config/ growth/ reporting/ storage/   # env, personas, flock fd 3, growth, report ledgers, storage
|- tests/evidence/   # 56 suite dirs, 341 *.test.ts, shared fixtures (AGENTS.md, card-news/AGENTS.md)
|- deploy/           # K3s manifests (k3s/) & operator helpers (AGENTS.md)
|- docker/           # API/render/browser worker & session-browser builds
|- scripts/          # release/ (pins, suites, typecheck, pr, release-lag, rollout-wait), ci/ (pr-review); AGENTS.md
|- .github/          # ci, release, pr-review, error-issues, autofix workflows; actions/verify
`- docs/             # structure, card-news, coupang-deals, daily-life, webtoon, retirement contracts
```
Keep CLIs beside the feature they run (`docs/structure.md`).

## WHERE TO LOOK
| Task | Location | Notes |
| --- | --- | --- |
| Drafts & ordinary/photo | `src/content/{normal-posts,draft-storage,normal-browser-cli,autonomous-photo-cli}.ts` | Single store; legacy quarantined; `src/content/AGENTS.md` |
| Review, buttons & publish | `src/review/{review-cli,review-buttons-cli,review,approved-dispatch-cli,review-publish}.ts` | Private default; exact dispatch, read-only reconcile; `src/review/AGENTS.md` |
| Legacy native schedules | `src/review/native-schedule-state.ts` | Retained validation, reporting, daily admission; no transport |
| Card news | `src/content/card-news.ts`, `src/review/card-news-requests.ts`, `docs/card-news.md` | `review-cli.ts card-news-tick`, `request-card --topic`, `card-news-sample --out` |
| Public-data cards | `src/integrations/public-data.ts`, `src/content/card-news-public-data.ts` | Tue/Thu/Sat (`SNS_CARD_PUBLIC_DATA`); `request-card --data`; fallback to news card |
| Daily-life post (paused) | `src/content/daily-life.ts`, `docs/daily-life.md`, `src/engagement/ai-comment-hides.ts` | `review-cli.ts daily-tick`; AI-mention hides on daily-life posts only |
| Eunji webtoon & text-story | `src/content/{webtoon,webtoon-policy,story,story-policy,text-story}.ts`, `docs/webtoon.md` | `webtoon-tick` (Mon/Wed/Fri 21h); `story-tick` (daily `text-story`, 22h) |
| Coupang deals | `src/content/{deal-collect-cli,deal-goldbox,deal-confirm-cli,deal-card}.ts`, `src/review/{deal-requests,deal-reply}.ts` | `deal-tick`, `request-deal`, `deal-confirm`; 1 reply/carousel; `docs/coupang-deals.md` |
| Partners revenue | `src/growth/deal-revenue.ts`, `src/integrations/coupang-partners-api.ts` | 4 account + 3 channel (`SNS_DEAL_CHANNEL_ID`) reports from `channel.since` |
| Reciprocity & adapters | `src/engagement/{reciprocity-cli,incoming-comments,web-api}.ts` | Discovery/inbound; HTTP/browser/Graph proof; `src/engagement/AGENTS.md` |
| Growth & reports | `src/growth/{growth-cli,browser-growth-state,threads-browser-api-cli}.ts`, `src/reporting/*-report-cli.ts` | Keep Graph/web/UI distinct; 1 perf report/KST day |
| Graph, OAuth, sessions, MCP | `src/integrations/{threads,threads-auth,threads-token-refresh,web-session-refresh-cli,threads-mcp}.ts` | Verified identity, atomic credentials; `src/integrations/AGENTS.md` |
| Writer, personas & locks | `src/content/writer.ts`, `src/config/{personas,file-lock}.ts`, `src/review/persona-cli.ts`, `src/runtime/{scheduler,health-cli}.ts` | 22 `JOBS`, Jieun off, binding != voice; lock map in `src/AGENTS.md` |
| Tests & CI/release/K3s | `tests/evidence/AGENTS.md`, `deploy/k3s/README.md`, `scripts/release/{pin.sh,suites.mjs}`, `scripts/ci/pr-review.mjs` | Kustomization owns digests; API build omits browser SDK |

## CODE MAP
Refs measured at `5e05a42`, lines at `edabb43` (`src/`: 262 TS files, ~47k LOC).

| Symbol | Type | Location | Refs | Role |
| --- | --- | --- | --- | --- |
| `NormalDraft` | Type | `src/content/normal-posts.ts:31` | 72 (15 files) | Shared draft record across legacy/review/auto paths |
| `BrowserCandidate` | Type | `src/engagement/browser-dom.ts:4` | 49 (13 files) | Exact observed post contract |
| `createNormalPostStore` | Function | `src/content/normal-posts.ts:214` | 21 (10 files) | Single store for legacy/review drafts |
| `DEFAULT_DATA_DIR` | Const | `src/config/env.ts:6` | 21 (11 files) | Repo/image root data fallback |
| `photoDispatchMatches` | Function | `src/engagement/photo-dispatch.ts:31` | 15 (8 files) | Asset/provider/author/attempt binding |
| `resolveReviewRuntime` | Function | `src/review/publish-runtime.ts` | 13 (4 files) | Trusted persona paths, account & owner-route binding |

## CONVENTIONS
- **Text stories (`2026-12-08`):** `review-cli.ts story-tick` (`SNS_TEXT_STORY=true`, container `text-story` in `sns-review-generate`, `*/30 21-23 * * *` KST, `/state/review-generation.lock`) generates 1/day `normalTheme: "text-story"` (`text-story.ts`, `story-policy.ts`) in `writeStory` 반말 voice without promos, photo refs, AI mentions, or profile boilerplate; rejects duplicate `reader_question` closings or recent `text-story`/`webtoon` topics; sends reject-only preview to card topic. `SNS_TEXT_STORY_AUTO_PUBLISH=true` dispatches `story-auto-<day>` from `22:00 KST` (`TEXT_STORY_PUBLISH_HOUR`, health deadline `23:00`) as `media_type: "TEXT"` with immutable `autoPublish`, isolated from the daily-life pause.
- **Coupang deals (`2026-12-17`):** Coupang's own Partners rows are the only price reference (owner 2026-12-10 "로우차트는 빼버리고 다른컨텐츠": no Lowchart reads, history, averages, savings or charts in collection, confirm or dispatch; legacy `priceHistory`/`originalPrice`/`discountRate`/`optionName` stay readable and saved texts stay bound). `SNS_DEAL_SOURCE` defaults to `ruliweb,arca,goldbox` (optional `algumon`, `jirum`, `quasarzone`). `deal-direct.ts` binds exact items from up to 6 public posts per board. Optional `algumon` stops on `/n/challenge` for 6h. `owner` uses `SNS_DEAL_LINK_FILE` (max 20). See `src/content/AGENTS.md` for board and catalog rules. Goldbox and `loadPartnersCatalog` use official Partners rows (30m cache, 1h 429 backoff, `DEAL_COUPANG_CATEGORIES`), with fresh Goldbox confirmation. `partnersDealProduct` reverse-matches `ports.catalog` before `api.search()` (with compact token matching on SEO-stuffed titles and `캔`/`개` + partial option matching); community deals >12h drop as `stale_deal_post` and 6–12h trail fresh; Partners price <= posted + `max(100 won, 1%)` (`deal_price_gone`); `DEFAULT_DEAL_MIN_PRICE` `5_000`, `DEFAULT_ELECTRONICS_MAX_PRICE` `2_000_000`; batches hold 1–3 (`DEAL_MAX_PRODUCTS`), newly rendered cards focus on 1 hero (`DEAL_CARD_PRODUCTS = 1`). `selectDealProducts` ranks community deals (`communityHot` first) ahead of Goldbox rows, then non-elec `DEAL_PREFERRED_PRICE` (`15_000–50_000`)/bulk -> unsaturated `DEAL_ELECTRONICS_PREFERRED_PRICE` (`15_000–150_000`) -> ordinary/`150k–500k` -> `isSlowConversionDeal` (`>500k`/large appliances/custom desktop PCs), cooling 3d family/brand repeats & diversifying batches (zero-search Goldbox excluded from search interleave). `deal-confirm` requires exact option and price, with a new uncached check tied to the ready Graph container (30s max) before sending. Dynamic `dealTopicTag` (`전자기기`/`자취템`/`핫딜`). New single covers lead with name, verified unit, pack and total (`dealDisplayOffer`), or total alone. Captions open `광고 ·`, point to the pin, give a practical tip and ask a category question. Keep community names out. Hash `dealCandidate.pinnedReply` (disclosure, URL on line 2, details) with the preview and preserve prior drafts. `dealBuyerPriority` favors familiar brands and recurring supplies. Slot 2 alternates `focus`/`standard` Dec 17–Jan 13 KST; Slots 1 & 3 counterbalance `card`/`text` (`dealFormatArm`, `dealTextCopy`, `deal-format-observations`) Dec 17–Dec 30 KST with the same `deal-confirm`, `dealTopicTag`, and pinned reply. `deal-report` pairs unique pinned links and Graph views for 7d CTR, reports same-age trial results and consecutive source failures. `SNS_DEAL_AUTO_PUBLISH=true` in `/state/runtime.env` (`SNS_DEAL_DAILY=true` in `/state/review-generation/runtime.env`, `DEAL_DAILY_CAP = 3`/KST day, `DEAL_AUTO_SLOTS` 11:59/15:59/19:59 KST collection, 12/16/20h publish). `SNS_DEAL_CHANNEL_ID` (`demo001` example) is default-off and must exist in Partners selector; Threads profile (2 renames/14d).
- **Card news & public data:** `SNS_CARD_AUTO_PUBLISH=true` in `/state/runtime.env` (`SNS_CARD_AUTO_DAILY` in `/state/review-generation/runtime.env`) grants automatic/approved cards at `1/KST day` (shared `17:00–01:00 KST`, auto from `AUTO_PUBLISH_KST_HOUR=18:00`, `CARD_AUTO_SLOT_KST_HOURS` 11/15/17h `-1..-6`, 15/17h backups `card_daily_covered`; topic cards `request-card --topic` `card-owner-<day>-N` bypass window/`dealCardSpacing` within the `1/KST day` cap), keeping reject-only preview, owner rejection, immutable `autoPublish`, no approval fields, and no unresolved replay. Public-data cards (`CARD_PUBLIC_DATA_SCHEDULE`: Tue 청약홈, Thu 정부24, Sat 실거래가; `SNS_CARD_PUBLIC_DATA=true` + env `DATA_GO_KR_SERVICE_KEY` from optional Secret `data-go-kr-api`, 56d `CARD_PUBLIC_DATA_REUSE_MS`, fallback to news card `card_public_data_unavailable` on `<5` facts/error/overflow; `request-card --data` / `card-news-sample --data`; exact figures, owner-applied datasets only). Block 7d topic/article reuse; penalize `recent-category:` & favor `story_variety_preferred`; feed newest 3 closings; share `post-closing.ts` & `post-repetition.ts`; trim longer cover title line on overflow; keep 반말 question captions.
- **Daily-life pause, webtoon & persona:** Daily-life photo+text stays paused (`SNS_DAILY_LIFE=false`, `SNS_DAILY_AUTO_PUBLISH=false`). When active: 1/day 22h (`21:00–22:45` `daily-tick`), 13 `DAILY_LIFE_ANGLES`, no `"다들 ...?"` within 2 posts, face-free photo (`SNS_DAILY_IMAGE_MODEL`, default `NANO_BANANA_IMAGE_MODEL`), `ai-comment-hides.ts` hides AI-mention replies on last-week daily-life posts (`ai-comment-hides-<account>.json`). **은지의 썰 만화** publishes Mon/Wed/Fri 21h (gen 20:00–23:30, question every 3rd ep). Persona facts live only in `PERSONAS.eunji.life` (`pickDailyLifeDetail`).
- **Authorship, engagement & notifications:** Owner writes ordinary Threads originals (`auto-post` and unrelated original/ad drafts stay off). Exchanges require confirmed follow, like, and repost before contextual comment (hardcoded `반하리` banned; duplicate wording checked; `lazyDiscovery` prioritizes `buyerTopicText` hints for ordering only; `또하리` `reengage` admits mutual-follow actors after progressive `reengageCooldownMs` (`24h->3d->7d`) and proceeds even during follow waits; `--limit 20` on exchange/invitations). Inspect validated pixels when syncing owner posts to persona context. Notifications stay in designated forum topics; `활동요약` disabled.
- **Models (no flash, no Claude, no sol):** ids live only in `src/config/models.ts` (guard `tests/evidence/architecture/model-registry.test.ts`; elsewhere name constants; node pins `SNS_*_IMAGE_MODEL`/`SNS_*_LLM_MODEL` update or drop in the same rollout). `DEFAULT_POST_LLM_MODEL` & `DEFAULT_CARD_LLM_MODEL` = `gemini-4-neon` (`SNS_POST_LLM_MODEL`/`SNS_CARD_LLM_MODEL`); `DEFAULT_COMMENT_MODEL` = `gemini-helium` (`SNS_LLM_MODEL`); `DEFAULT_MODEL_CHAIN` = `gemini-helium` -> `ais-helium` -> `ais-4-neon` (`SNS_LLM_FALLBACK_MODELS`); `DEFAULT_CARD_JUDGE_MODEL` = `gemini-helium` (`SNS_CARD_JUDGE_MODEL`), `CARD_VISION_FALLBACK_MODEL` = `gemini-4-neon`; `AUTOFIX_MODEL` & `DEFAULT_PR_REVIEW_MODEL` = `gemini-helium` (`REVIEW_MODEL`). Images: `NANO_BANANA_IMAGE_MODEL` = `gemini-nano-banana-2.1` (LiteLLM `generateContent`, `DEFAULT_LLM_BASE_URL`); `FLOW_IMAGE_MODEL` = `flow-nano-banana-3`; `READABLE_*_IMAGE_MODELS` append-only; `SNS_CARD_IMAGE_MODEL=gpt-image-*` explicit only.
- **K3s & runtime contracts:** All `sns` workloads are single-pod StatefulSets (`sns-<role>-0` / `sns-<domain>-<role>-0`, `podManagementPolicy: Parallel`, zero Deployments; new Git resources start at 0 replicas until old pod exits). Bun runs TS directly (`@types/bun ^1.4.4`, strict, `noEmit`, ESNext/Preserve, bundler). Guard exported-runner CLIs with `import.meta.main` (`incoming-cli.ts` unguarded -> `reciprocity-cli.ts`). `SNS_ENV_PATH` / `SNS_DATA_DIR` select `/state/runtime.env` & `/data` (`DEFAULT_DATA_DIR`; default `SNS_OPERATION_MODE=review`, env only tightens). Legacy CLI/native reservations retired (`ownerReview` off auto; value-import cycles & trailing imports fail `import-cycles.test.ts` with zero baselines; `SNS_EUNJI_AUTO_POSTS_ENABLED=true` keeps Jieun/ads off). `--web-api` / `SNS_THREADS_TRANSPORT=web-api` (`SNS_WEB_SESSION_PATH`) fails if runtime disagrees. Manual/approved/auto share 1 KST daily cap (`scheduled` != published; `approved-post` `flock` excludes legacy native). Private images live in `review-assets/`; approvals bind bytes/message/room; delivery reserved pre-Telegram. Outcomes separate `planned`/`published`/`recorded`/`no_action`/waits/unresolved. `NormalDraft` (`kind: normal`, `reciprocity-invite`) reserves `status: publishing`, `publishChannel: browser`, `mainAttemptedAt` pre-dispatch; unmarked normals quarantined; 2:1 planner (`--kind community` invite-only; unlimited browser cap).

## ANTI-PATTERNS (THIS PROJECT)
- Owner 2026-12-17 "게시예정만전송". Deployments and collection never send sample messages. Preview only actual publication candidates through the existing reserved review route. Keep offline renders local.
- Never create a second draft store or drop historical validators when retiring execution paths.
- Never fabricate approval, Telegram IDs, or photo proof; never replay unresolved intents (reconcile via fresh readback).
- Never equate exit 0, `no_action`, granted scopes, or ready browser with a verified public effect.
- Never clear holds on credential refresh or alternate transport success (`browser`/`--web-api` paths coexist only with known API-access hold `meta_api_access_blocked_200`; other restrictions/cooldowns still apply).
- Never select, reset, discard, alter, or reuse quarantined unmarked normal drafts; preserve stale locks and unresolved history.
- Never overwrite mutable runtime state with bootstrap Secrets or put secrets/profiles/private state into Git/logs/docs/builds.
- Never bind Jieun to Eunji, infer identity from persona labels, or treat migrated files/old metrics as live cluster/growth proof.

## UNIQUE STYLES
- Ads, ordinary posts, and invitations follow separate rules; topic weighting requires measured evidence.
- Zero follower baselines keep `%` changes `null` (unavailable != `0`); API and UI metrics stay distinct.
- Jieun stays off in separate files; review captions keep conversational voice, originals enforce 500 chars/UTF-8 emoji (`SNS_POST_LLM_MODEL || DEFAULT_POST_LLM_MODEL`); comment/reply models stay separate and never degrade to text-only.
- Browser account identity and official app OAuth identity stay strictly separate.

## COMMANDS
```bash
sh scripts/release/typecheck.sh
bun scripts/release/suites.mjs   # host gate minus suites-excluded.txt; suites-browser.txt in render image
bun test --isolate ./tests/evidence/scheduler
sh deploy/k3s/check-pins.sh
bash docker/build-api-worker.sh IMAGE
sh scripts/release/pr.sh
sh scripts/release/prune-merged.sh
sh scripts/release/release-lag.sh
# Status: reciprocity-cli, normal-browser-cli, growth-cli, persona-cli, review-cli, autonomous-photo-cli, threads-browser-api-cli; approved-publish-cli context; performance-report-cli plan --config ...
```

## NOTES
- **CI/Release:** PRs (`scripts/release/pr.sh`) require only `verify` (`suites.mjs` `--isolate --timeout 120000`, `typecheck.sh`, `check-pins.sh`; docs-only runs the model guard; never rename `verify`); `ai-review` is advisory (`scripts/ci/pr-review.mjs` `DEFAULT_PR_REVIEW_MODEL` via LiteLLM: `차단` fails, `주의`/`참고` open 1 issue, model errors exit 0; see `scripts/AGENTS.md`), squash auto-merge, `release.yml` (`sns-release`, `pin.sh --commit` `[skip ci]`, `rollout-wait.sh`, `release-lag.sh --grace-minutes 60`; Bun 1.4.2 SHA-256 `toolchain.sh`, TS 5.9.3; `.omo/` untracked).
- **K3s & state:** `/var/lib/sns-k3s` live (NAS frozen); generators mount model config & Telegram only; `deal-collect.yaml`, `runner.yaml` (`privileged`). `scheduler.ts` lists 22 `JOBS` sharing `/state/{publish,growth}.lock`, `/state/activity-report/performance.lock`; `approved-dispatch-cli.ts watch` joins FIFO; `sns-session-browser` syncs cookies 10m; `native-history.ts` preserves `nativeExchange` history; cluster browser at `http://192.0.2.10:30790/browser`.
- **Children & couplings:** `{src,src/{content,review,engagement,integrations,runtime},tests/evidence,tests/evidence/card-news,deploy,scripts}/AGENTS.md`, `deploy/k3s/README.md`, `docs/retired-workflows.md`. Couplings: `deploy/k3s/web-tunnel.ts` -> `src/engagement/api`; `preflight.sh` -> `/app/src/{engagement/native-history,config/file-lock}.ts`; `docker/browser-worker-loader.mjs` -> `scripts/omowright.mjs` (`browser-worker-sdk.sha256`); no `mock.module`, `threads-auth.ts` spawned only as child; `native-api-read-page.ts` search notes unverified live.
