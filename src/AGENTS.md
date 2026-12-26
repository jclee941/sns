# RUNTIME FEATURE BOUNDARIES

## OVERVIEW

Runtime source ownership and cross-feature state contracts; score 14 earns this distinct domain beneath repository build/deployment guidance (262 TS files, ~47k LOC, no source files directly in `src/`). `config/` (10 files, 0.8k LOC, referenced from ~190 files), `growth/` (12, 1.7k), `reporting/` (8, 1.3k) and `storage/` (5, 0.6k) score below 8 and are covered here.

## STRUCTURE

```text
src/
|- config/        # Environment replacement, persona/account binding, shared flock helper
|- content/       # Draft store, writers, card-news and Coupang deal pipelines, photo posts; see local guidance
|- review/        # Private candidate lifecycle, card/deal requests, exact selected publisher; see local guidance
|- engagement/    # Effect adapters, native web API and durable action journals; see local guidance
|- growth/        # Separate Graph, UI and authenticated-web measurements
|- reporting/     # Read-only activity collection plus reserved delivery batches
|- integrations/  # Graph/web HTTP, OAuth, MCP read server, webhooks; see local guidance
|- storage/       # Shared storage authority and offline migration
`- runtime/       # JOBS table, health checks, job outcomes, error-issue autofix; see local guidance
```

## WHERE TO LOOK

| Contract | Location | Specific responsibility |
| --- | --- | --- |
| Ownership and runtime layout | `../docs/structure.md` | Entrypoint/image/operator path coordination |
| Environment writes | `config/env.ts` | Simple `KEY=value` parsing; locked, synced, atomic replacement |
| In-process flock | `config/file-lock.ts` | `flock(1)` on inherited fd 3, verified via `/proc/self/fdinfo`; no lock-holder process remains |
| Job table and outcomes | `runtime/scheduler.ts`, `runtime/job-outcomes.ts`, `runtime/health.ts` | Each `JOBS` argv selects its queue, lock or unlocked command; outcomes and health are observations |
| Core storage authority | `storage/core-storage.ts`, `storage/migrate-cli.ts` | Private `json`/`maintenance`/`sqlite` marker; migration is an explicit CLI |
| Persona resolution | `config/personas.ts` | Voice selection versus verified app/browser identity |
| Draft persistence | `content/normal-posts.ts`, `content/draft-storage.ts` | Account-specific normal store consumed across features (`legacyDraft` in `normal-posts.ts`; leaves `normal-post-error.ts`, `draft-text.ts`, `photo-provenance.ts`) |
| Approval state machine | `review/review.ts`, `review/review-types.ts` | Immutable selection and legal draft transitions |
| Trusted publisher context | `review/review-publish.ts`, `config/runtime-paths.ts` | `config/runtime-paths.ts` holds `REVIEW_RUNTIME_PATHS`; `resolveReviewRuntime` binds process paths to trusted persona/runtime row |
| Owner interactions | `review/review-buttons.ts`, `review/review-callback.ts`, `review/approved-dispatch-cli.ts` | Exact preview association and atomic callback selection; separate publisher watches durable approvals |
| Model registry & LiteLLM status | `config/models.ts`, `config/served-models.ts` | Dependency-free model IDs, role defaults, append-only readable image validators, `DEFAULT_LLM_BASE_URL`, and `modelUnavailable400`/`providerRouteUnavailable` |
| Model output | `content/writer.ts`, `content/invitation-photo.ts`, `integrations/image-gen.ts` | Independent original/comment model selection and reference-bound private photos |
| Historical engagement admission | `engagement/native-history.ts`, `engagement/reciprocity-journal.ts` | Preserve retired native history unchanged; exclude duplicate effects and enforce claims, holds and inherited publish lease |
| Report delivery | `reporting/activity-report.ts`, `reporting/activity-report-state.ts` | Collection/planning versus durable batch reservation |
| Measurement checkpoints | `growth/growth-state.ts`, `growth/browser-growth-state.ts`, `growth/deal-revenue.ts` | Account-bound API and UI stores; posts keep `aged.at24h`/`at72h` observations; Partners report days in `deal-revenue-<id>.json` record whether each report returned a row, and `collect` reports `coverage` (missing never 0) |
| Card performance | `growth/card-performance.ts`, `growth/post-repetition.ts`, `reporting/performance-report.ts` | Card topic feedback and the one-per-KST-day performance message, including weekly closing and card category counts from Graph posts and published drafts |

## CONVENTIONS

- `resolveReviewRuntime` matches `SNS_ENV_PATH` to a persona row and requires its data directory; `web-api` must agree with the trusted runtime transport, while only the legacy browser branch requires the CDP URL.
- Browser adapters use `SNS_OMOWRIGHT_LOADER`, falling back to `/opt/sns-browser/scripts/omowright.mjs`. K3s engagement jobs select `--native-api` through the separate browser image and one SDK-owned page; API-image publication uses the protected HTTP session without a packaged browser SDK.
- Fresh callback approvals wake `review/approved-dispatch-cli.ts watch` through the shared draft store. The credentialed publisher executes the exact selection under the shared publish flock; the bot's sanitized runtime and Telegram secret remain separate from Threads credentials.
- Original generation uses `SNS_POST_LLM_MODEL || DEFAULT_POST_LLM_MODEL` (`config/models.ts`, re-exported from `content/writer.ts`) and permits paragraphs within the 500-character body limit, counting emoji by UTF-8 bytes. Comments and replies keep `SNS_LLM_MODEL` (`DEFAULT_COMMENT_MODEL`) and their own validators.
- Environment parsing is deliberately not a general dotenv interpreter; credential updates preserve unrelated keys and use mode `0600`. `config/atomic-file.ts` `writeFileAtomic` (temp file + rename, default `0600`) is the shared atomic writer; `ENV_PATH` is `SNS_ENV_PATH`, else `$HOME/.env`.
- `growth/` and `reporting/` CLIs expose `run<X>(args, ports)` returning `{ code, value }` plus `run<X>Cli(args = Bun.argv.slice(2))`; stores take injected `ports`/`io` with real defaults. Data files are per account (`<name>-<accountId>.json`); report topics use Korean `TOPICS` identifiers (스하리, 반하리, 게시기록, 팔로우기록, 좋아요기록); time math goes through `config/kst.ts`.
- Report inspection does not acquire a delivery lock, mutate source journals or contact Telegram; execution reserves each batch before transport.
- Growth API checkpoints pair `growth-<id>.json` with `growth-posts-<id>.json`; UI checkpoints use `browser-growth-<id>.json` or browser-namespace `browser-growth-browser-<id>.json`.
- Authenticated web reads identify their source as `threads-web-graphql`; UI and official Graph collection are separate contracts.
- Retired native reservation execution leaves its state validator in `review/native-schedule-state.ts`. Legacy drafts, ads, autonomous records, unknown attempts and journal history remain readable without migration or rewriting; see `../docs/retired-workflows.md`.
- Theme adjustment requires normal `charm-*` posts aged at least 24 hours, at least 50 views and two posts per theme; keep at most two preferred themes and 30 daily summaries.
- Lock files: `/state/publish.lock` (Threads effects, deal collection, token/web-session refresh), `/state/review-generation.lock` (card/photo generation), `/locks/deal-generation.lock` (`deal-tick`), `/state/review-buttons.lock`, `/state/growth.lock` (`growth`, `growth-browser`, `deal-revenue`), `/state/deal-confirm.lock` (`deal-confirm`, off the publish queue), `/state/activity-report/performance.lock` (`performance-report`). Publish workers and exact dispatch share `/state/publish.queue/`: FIFO live tickets, no wait timeout, execution budgets from lock entry. `comments`, `deal-collect` and exact `deal-publish` selections are priority tickets, ordered within the same queue and bounded by the existing `turnstile` and `priority` flocks. Exact selections never coalesce. A repeated scheduler tick coalesces without replacing the active run’s outcome. Only the other nonblocking scheduler locks use exit 75 for lock contention.
- Account lock: `reciprocity-<id>.json.lock/` is shared by app, browser and draft writers. `owner.json` identifies the holder; its exclusive directory flock proves liveness. Under the data-directory allocator flock, a contender moves only a proven-dead owner's directory intact to `.recovered-locks/`. Health reports missing or invalid ownership without reclaiming it. Recovery does not clear claims, holds or unresolved effects.

## ANTI-PATTERNS

- Scheduler outcome receipts are observations, never permission to replay a job; health never repairs claims, locks, holds or unresolved effects; GitHub issues are alerts, not retry authority.
- Do not replace report uncertainty with another delivery reservation or reclaim a stale report/environment lock by age.
- Value-import cycles and trailing column-0 `import` statements fail `tests/evidence/architecture/import-cycles.test.ts` (zero cycles permitted): put shared types, constants and pure helpers in leaf modules, write type-only dependencies as `import type`, and never break a cycle with a dynamic `import()`.
- Do not treat unavailable UI measurements as zero; preserve the prior observation.
- Do not point selected publication at a merely similar runtime row or assume an app ID authenticates a browser identity.
