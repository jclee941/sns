# SCHEDULER, OUTCOMES AND HEALTH

## OVERVIEW

The in-pod scheduler (`scheduler.ts`), its durable per-job receipts (`job-outcomes.ts`) and the health/alert path built on them (10 files, 2.3k LOC; `scheduler.ts` 458, `health.ts` 450, `error-issues.ts` 351, `job-outcomes.ts` 324). Earns its own file as a distinct operational domain (exit-code semantics, backoff and alert thresholds not stated in `../AGENTS.md`).

## Code Review Rules

- **Exit-code and receipt semantics:** Preserve exit `75` as a neutral deferral (no failure streak or alert) and exit `2` as a target-scoped failure (no job backoff or `job_failure` alert). Never treat outcome receipts, exit `0`, or GitHub error issues as replay authority or proof of a public effect, and keep `parseJobOutcome` compatible with existing persisted receipts.
- **Read-only health and manifest sync:** Keep health checks strictly read-only (no write locks, credentials, network calls, or automatic repair of claims, locks, or holds), ensure queued un-admitted jobs exit cleanly on shutdown without corrupting streaks, and keep `JOBS` changes synchronized with K3s manifests and `terminationGracePeriodSeconds`.

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Add or change a scheduled job | `scheduler.ts` `JOBS` | `argv` picks the lock/queue; `timeout` feeds `terminationGracePeriodSeconds >= timeout + 60` (checked by `tests/evidence/k3s-manifests/manifests.test.ts`) |
| Publish FIFO | `publish-queue-cli.ts`, `../config/publish-queue.ts` | `QUEUE_CLI` wraps a job under `/state/publish.lock`; `publishEnvironment` derives the per-job deadline env (`SNS_COMMENTS_DEADLINE_AT` etc.) |
| Receipt shape, history, streaks | `job-outcomes.ts` | `MAX_HISTORY = 200` runs per job, diagnostics kept for the last `DIAGNOSTIC_HISTORY = 40` |
| Backoff and idle stretch | `scheduler.ts` `failureBackoffMs`, `idleStretch` | Three identical run-level failures pause the job twice its shortest gap, 15 min to 2 h |
| Health findings | `health.ts`, `health-{types,probes,delivery}.ts` | Facade over typed discriminated-union `HealthFinding` (`health-types.ts`), read-only probes (`health-probes.ts`), and ledger delivery (`health-delivery.ts`); `OUTCOME_CLOCK_SKEW_MS` lives in `job-outcomes.ts` |
| Telegram alert text | `health-alert.ts`, `alert-korean.ts` | Delivery ledger and recovery notices; owner topic only |
| GitHub error issues and autofix | `error-issues.ts`, `error-issues-autofix*.ts` | Alerts, not retry authority; `ERROR_REPOSITORY` is fixed (`repository_refused` otherwise); REST inventory, never search; autofix runs in a Docker sandbox with `--network none --read-only` and hooks disabled; `health-cli.ts:48-52` creates issues only when the issue env file sets `SNS_ERROR_ISSUES_ENABLED=true` and the ambient value is not `false` |
| T3 Code defect webhook | `t3-defect-webhook.ts`, `health-cli.ts` | Fail-closed protected env grant (`SNS_T3_DEFECT_WEBHOOK_ENV_PATH`, ambient may only restrict), HMAC-SHA256 (`X-T3-Signature-256`), `publicFinding`-redacted payload + optional local CF status files (`SNS_CF_R2_STATUS_PATH`, `SNS_CF_PROXY_STATUS_PATH`), durable cooldown ledger (`*.t3-defect.json`), fail-open on delivery errors |

## CONVENTIONS

- Engagement jobs are phase-separated across each 30-minute cycle so they never pile into `/state/publish.queue` at `:00/:30`: `exchange` runs at `:02,:32` (`:03,:32` during automatic deal publish hours), `followers` at `:05,:20,:35,:50` (`:06,:20,:35,:50` during deal publish hours), and `invitations` at `:11,:41` (always clear of `:00..:02`). Both schedules share one active child, the original admission and backoff rules, and a common health check.

- Exit codes: `0` ok; `75` (`flock -E 75`, or a busy store reported by the command) is a neutral deferral that never counts as a failure and keeps the streak; `2` is target-scoped (`TARGET_SCOPED_FAILURE_KEY`): visible in history but never starts a backoff and never reaches the `job_failure` alert; any other non-zero, timeout, `error` or `reason` is a run-level failure.
- `JOBS` (22): `exchange`, `invitations`, `followers`, `comments`, `auto-post`, `review-generate`, `card-news`, `daily-life`, `webtoon`, `text-story`, `deal-generate`, `deal-collect`, `deal-confirm`, `review-buttons`, `growth`, `growth-browser`, `deal-revenue`, `token-refresh`, `health`, `activity-report`, `performance-report`, `web-session-refresh`. `health` and `activity-report` run unlocked; `daily-life`/`webtoon`/`text-story` wait up to 120 s for `/state/review-generation.lock`.
- Outcome files live in `SNS_JOB_OUTCOMES_DIR` (default `/state/scheduler-outcomes`), one JSON per job with a `history` array; writes go through `nextJobOutcome`, never by hand.
- `health.ts` defaults: 10 consecutive failures, 6 consecutive deferrals, a 10 minute freshness grace, 30 minute stale card/deal claim age, 4 hour/3 like reply-starvation window. A Threads `rate_limit` stop or `native_read_provider_wait` is the protective wait working and is not alerted.
- `repeated_generation_failure`: the same generation failure repeating within one KST day (`REPEATED_FAILURE_THRESHOLD` 3, id `repeat-failure:<kind>:<day>:<key>`). `post_slot_missed` carries `slotState` `refused` (rejected before publication, nothing public) or `unresolved` (outcome unknown); the alert says neither is resent. Changing a finding template changes issue fingerprints.
- Shutdown: a queued child whose own `<job>.active` stamp is still 0 (waiting for the publish lock) is ended at once (TERM, KILL after 5 s) and logged as `shutdown_unadmitted` without a receipt or streak change; an admitted child drains within its budget. For opted-in `resumeUnadmitted` jobs (`exchange`, `invitations`, `followers`, `web-session-refresh`), `shutdown_unadmitted` records a consume-once `<job>.unadmitted.json` handoff preserving the original slot `requestedAt`; on restart, the handoff is unlinked before launch and resumes only while still strictly before the next regular fire, uncovered by a newer outcome, and (for non-priority jobs) outside the `:58..:02` deal-protected window.
- Health reads outcomes, drafts and request files only: no credentials, no network, no repair of claims, locks or holds.

## ANTI-PATTERNS

- Do not treat an outcome receipt, a clean exit 0 or a 75 as proof of a public effect or as permission to replay.
- Do not widen `MAX_HISTORY` or add failure keys without checking `parseJobOutcome` (older receipts must still validate).
- Do not add a job to `JOBS` without its manifest entry and the matching termination grace.
- Do not make health alert on exit 2 or on busy exits without a streak threshold: both are routine.
