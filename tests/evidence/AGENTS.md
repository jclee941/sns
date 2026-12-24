# REGRESSION EVIDENCE FIXTURES

## OVERVIEW

Tracked regression suites and fixtures for every feature; 56 suite directories, 341 flat `*.test.ts` files; distinct test domain (score >15: files, subdirs, shared fixture exports). Card news has its own `card-news/AGENTS.md`.

## Code Review Rules

- **Determinism and test boundaries:** Reject `mock.module`, fixed sleeps or polling timers used for synchronization (use IPC/events and injected clocks), or mocking away real filesystem locks/byte checks in photo or state tests. Keep `suites-excluded.txt` synchronized when adding or renaming browser-bound test files.
- **Isolation from live state:** Never point fixtures at `/state`, `/data`, or a real `SNS_ENV_PATH`, never import `src/integrations/threads-auth.ts` directly into a suite, never substitute real credentials or tokens for synthetic sentinels, and never invoke operator `execute` or operational scripts from tests.

## WHERE TO LOOK

| Area | Directories | Source under test |
| --- | --- | --- |
| Card news | `card-news/` (see its AGENTS.md) | `src/content/card-news*`, `src/review/card-news-requests.ts` |
| Public-data card facts | `public-data/` | `src/integrations/public-data.ts`, `src/content/card-news-public-data.ts`; fake fetch and fixed clocks |
| Eunji webtoon | `webtoon/` | Script and reference-edit boundaries, KST grants and Graph carousel dispatch |
| Coupang deals | `deals/` (`publication` 1036 lines, `collector`, `requests`, `hotdeal-sources`, `source-freshness`, `discount-floor`, `reply-variant`, `pin-mutation`, `partners-api`, `partners-reports`, `coupang-confirm`, `dispatch-waits`, `generation`, `source`, `headline`, `failure-detail`, `deal-performance`, `conversion-and-budget`; synthetic Partners keys only; Algumon HTML in `deals/fixtures/`) | Hot-deal collection (Algumon, Ruliweb, Jirum and Goldbox), Coupang price confirmation, deal auto-publish, affiliate reply, Partners reports |
| Native API | `native-api/` (46 tests; `reads` 1433, `cli` 671, `mutations` 645, `effects` 592 lines), `target-continuity/` | `src/engagement/native-api*.ts`; `direct-parent-fix.md` regression note |
| Engagement adapters | `action-adapter/`, `reply-adapter/`, `follow-back/`, `reactor-returns/`, `reciprocity-responses/`, `web-api/`, `unfollow/`, `discovery-skip-memory/`, `account-quality/` | `src/engagement/` browser, HTTP, journal and unfollow paths |
| Reciprocity and incoming | `eunji-all-interactions-20261028/` (`all-interactions` 1139 lines), `incoming-comments/`, `official-incoming/`, `acknowledgement-reconcile/`, `threads-webhook/`, `ai-comment-hide/` | `reciprocity-cli.ts`, `incoming-comments.ts`, webhook inbox, `ai-comment-hides.ts` (daily-life hide sweep) |
| Login and session | `browser-login/`, `threads-http/`, `threads-session/`, `threads-token-refresh/`, `threads-mcp/` (+ `interop/` with own lockfile) | `src/integrations/threads-*`, `deploy/operator/export-web-session.ts` |
| Review and approval | `api-review/`, `review-route-migration/`, `review-rename/`, `review-setup/`, `sns-forum-review/`, `daily-approved/`, `approved-graph/`, `publication-absence/` | `src/review/`, Graph transport, one-time media route |
| Persona and model | `persona-evidence/`, `model-usage/`, `model-settings/` | `src/content/persona-evidence.ts`, `src/review/persona-input.ts`, model usage metering and `createModelSettingsHandler` |
| Photos | `api-photo/`, `autonomous-photo/`, `autonomous-interop/`, `body-photo-policy/`, `eunji-body-reference/`, `invitation-photo/` | `src/content/autonomous-photo-*`, `src/engagement/api-photo*.ts` |
| Reporting, health, growth | `activity-report/`, `error-issues/`, `health-watchdog/`, `growth/` | `src/reporting/`, `src/runtime/health*`, `src/growth/` |
| Scheduler, deploy, release | `scheduler/` (`lock-fixture.ts`, `cancellation-process-fixture.ts`, `publish-queue-fixture.ts`), `k3s-manifests/`, `release-pins/` (`release-lag`, `prune-merged`, `pins`, `rollout-wait`, `run-suites`, `verified-tree`, `sdk`, `pr-review-model`) | `src/runtime/scheduler.ts` `JOBS` vs `deploy/k3s/`, `scripts/release/*.sh`, `scripts/ci/pr-review.mjs` |
| Historical state | `historical-drafts/`, `sqlite/` (IPC child drivers `process.ts`, `watch-process.ts`), `atomic-file/` | Shared reads, quarantine, storage migration, admission, atomic replace with lock fd kept |
| Architecture guards | `architecture/` (source-scan guards that keep each consolidated contract in its one module; `source-scan.test.ts` pins the comment stripper; `model-registry.test.ts` & `model-literals.test.ts` enforce `src/config/models.ts` invariants I1–I7, Scope A/B/C, and CPA 400/route classification; `test-hygiene.test.ts` bans test sleep/polling/`mock.module`; `emoji.test.ts` guards single emoji class; `docs-consistency.test.ts` checks advisory `ai-review` and deal community-name docs; `import-cycles.test.ts` enforces zero static/lazy value-import cycles, guards `require`/`createRequire`/computed `import()`/bottom imports; `layer-boundaries.test.ts` guards `config/`·leaf `integrations/`·`record.ts`·Bearer auth·no workstation home paths·pure `review-receipts.ts`·`storage/core-*`) | `src/**`, `scripts/**`, `deploy/**`, `.github/**`, `evals/**`, docs |
| Recovery record | `ulw-auto-20261028-063438/` | Two tests plus operational scripts |
| Photo transport fixture | `autonomous-photo/photo-transport-fixture.ts` | Imported by `autonomous-photo/configure-path.test.ts` |

Recent contracts and their suites: review-button poll stage/cause and `.retry` -> `sns-forum-review/telegram-unavailable`; health `repeated_generation_failure` -> `health-watchdog/repeated-failures`, post/deal `slotState` -> `health-watchdog/post-slots`, `deal-slot`; journal `reengage` -> `follow-back/reengage-tag`, `eunji-all-interactions-20261028/`; `sourceSummary` -> `deals/source-freshness`, `collector`; reply `variant` -> `deals/reply-variant`; revenue rows coverage -> `deals/partners-reports`; aged `at24h`/`at72h` -> `growth/growth-aged-posts`.

## CONVENTIONS

- Suites import source through `../../../src/...`; no suite uses `mock.module`.
- Model assertions follow MC-06: default-model assertions import constants from `src/config/models.ts`, explicit-override tests use synthetic IDs, historical `READABLE_*` receipt tests stay frozen, and per-role literal IDs are pinned only in `architecture/model-registry.test.ts`.
- Shared fixtures cross directories; check every importer before changing one: `shared/temp-dir.ts` (`createTempDir`/`removeTempDir`, ~158 files), `sqlite/fixture.ts` (`createCoreFixture`; sqlite only), `approved-graph/fixture.ts` (`ACCOUNT`, `graphWorld`, `fakeGraph`, `sha256`; ~25 files: card-news, deals, invitation-photo, review-rename, webtoon), `native-api/read-fixture.ts` (~45 files) and `mutation-fixture.ts` (~13; follow-back, unfollow), `web-api/fixture.ts` (`wireFixture`; ~33 files incl. incoming-comments, official-incoming, threads-webhook, follow-back, reactor-returns), `official-incoming/fixture.ts` (`graphWire`; persona-evidence, native-api, ai-comment-hide, threads-webhook), `target-continuity/fixture.ts` (unfollow, native-api), `autonomous-photo/fixture.ts` (photo suites), `api-photo/fixture.ts` (`threads-session/identity.test.ts`), `api-review/fixture.ts` (`sqlite/`), `deals/fixture.ts` (card-news, publication-absence), `model-usage/fixture.ts` (`expectUnavailableUsage`), `shared/chat-format.ts` (`expectStrictChat`), `shared/source-scan.ts` (`repoFiles`, `findInFiles`, `formatHits`: comment-stripped `path:line` scans for `architecture/`), `shared/import-graph.ts` (`fileEdges`, `moduleGraph`, `cycles`, `cycleEdges`: text/transpiler import graph without importing `src`).
- Fixed synthetic clocks/identities (`NOW`, `T0`, account `demo_acct`) and sentinel secrets (`SYNTHETIC_TOKEN_DO_NOT_EXPOSE`) are asserted absent from output; never swap in real values.
- `shared/browser-loader.ts` (`resolveBrowserTestLoader`) resolves the real browser SDK from override, `SNS_OMOWRIGHT_LOADER`, `/opt/sns-browser/scripts/omowright.mjs`, or local `$HOME` fallback without hardcoding workstation paths.
- `shared/fixture-loader.ts` injects a fake `Sdk` from `src/engagement/browser.ts` via `setRuntime` for `action-adapter/`, `follow-back/`, `reactor-returns/`, `reply-adapter/`, `native-api/`, `persona-evidence/` and `scheduler/`; `loadOmowright()` throws until it is set.
- Every suite has a local `tsconfig.json` extending the root with `include: ["./*.ts"]`, except: `official-incoming/` also includes `../incoming-comments/*.ts` and `../threads-http/threads-http.test.ts`; `threads-http/` adds `DOM` lib; `threads-mcp/` adds strict/`verbatimModuleSyntax`; `release-pins/` adds `allowJs` for the release `.mjs` scripts; `persona-evidence/` has extra `collector`/`consumers`/`input` tsconfigs.
- Process fixtures (`sqlite/process.ts`, `sqlite/watch-process.ts`, `scheduler/*-fixture.ts`, `threads-mcp/interop/server-driver.ts`) sync over IPC/events, never timers. `persona-evidence/input-runtime-layout.ts` runs separately with sudo against an explicit fixture root, never production state.
- `threads-http/auth-lifecycle.test.ts` and `approved-graph/media-route.test.ts` spawn `src/integrations/threads-auth.ts` as a child process. `release-pins/` exercises scripts only in a temporary checkout with inert Git; it never commits or publishes.
- Stateful suites build their account directories under temporary paths; restore test-owned injected runtime between cases.

## COMMANDS

```bash
bun test --isolate ./tests/evidence/<area>/<name>.test.ts
tsc --project tests/evidence/<area>/tsconfig.json --pretty false
bun scripts/release/suites.mjs   # exact host-gate list CI runs with --isolate --timeout 120000
```

- Gate discovery: `scripts/release/suites.mjs` globs `**/*.test.ts`, and drops only the exact `suites-excluded.txt` paths (real-Chrome files in `action-adapter`, `reply-adapter`, `follow-back`, `reactor-returns`, `browser-login`; Chrome-rendering card-news files; the browser-SDK `autonomous-photo/configure-path`; MCP packaging); a stale exclusion fails discovery. Every browser-excluded file in `suites-browser.txt` runs inside the built render image at release, and `threads-mcp/packaging.test.ts` runs against the published digests before `pin.sh`. Add a browser-bound file to `suites-excluded.txt` when adding or renaming one.

- `threads-mcp/packaging.test.ts` is an opt-in Docker check: it skips only while `SNS_MCP_API_IMAGE` and `SNS_MCP_BROWSER_IMAGE` are both unset, and fails if either is missing or not an `@sha256:` digest.
- Tests exclusively for the retired legacy CLI, native reservation execution and retired deployment/cutover are removed. Shared storage, media, admission, Graph and browser regressions remain.

## ANTI-PATTERNS

- Never run `ulw-auto-20261028-063438/continue-bundle.ts`, `continue-repost.ts`, `continue-repost-browser.ts`, `observe-receipt.ts` or `inspect-state.ts` as tests; they are operational scripts.
- `photo-transport-fixture.ts` is never a production artifact.
- Never import `src/integrations/threads-auth.ts` in a suite (it constructs OAuth dependencies) or use real account credentials, sessions or runtime files.
- Do not point a fixture at `/state`, `/data` or a real `SNS_ENV_PATH`.
- Do not generalize fixed continuation targets into discovery, publication or account-selection tooling.
- Do not use recorded results JSON as current account, deployment or effect evidence.
