# Bounded Threads engagement module

## Operator integration

The parent CLI is `src/engagement/engagement-cli.ts`: `status`, `search --query ...`,
`run --query ...`, and `repost POST_ID`. `run` and `repost` remain read-only
unless `--execute` is supplied. Automatic selection uses external text posts,
filters obvious promotional/solicitation content, and attempts at most one
eligible repost per invocation. The account journal caps successes at three
per rolling 24 hours and does not pretend to perform follows or likes.

The deployed OAuth upgrade route is
`https://sns.example.com/threads/login?engagement=1`. It preserves existing scopes,
requests `threads_keyword_search`, and rejects account substitution. A granted
scope is still not proof of approved public discovery.

Meta activity restriction `2207051` returns `account_restricted`. CLI execution
persists and honors `SNS_WRITES_PAUSED_REASON`; the status command shows it.
The same marker prevents normal publishing. No new token or search scope
silently clears that marker. Operator review is required before resuming.

This is a library, not a CLI, scheduler, OAuth handler, or deployment. Importing
it and constructing a client perform no HTTP calls and no public writes.
Discovery only reads; planning only reads local state. Only `executeRepost`
can issue one public POST. No follows, likes, generated replies, profile
discovery, scraping, browser fallback, or automatic selection/execution loop
is implemented.

## Public interface (`../src/engagement/engagement.ts`)

```ts
checkEngagementCapabilities(grantedScopes: readonly string[]): {
  readonly keywordSearch: ScopeCheck;
  readonly repost: ScopeCheck;
  readonly publicDiscovery: "unverified";
  readonly follow: "unsupported";
  readonly like: "unsupported";
};

createThreadsEngagement(options: EngagementOptions): Promise<ThreadsEngagement>;

interface ThreadsEngagement {
  readonly accountId: string;
  readonly capabilities: ReturnType<typeof checkEngagementCapabilities>;
  readonly findKeywordCandidates:
    (query: string, limit?: number) => Promise<CandidateLookup>;
  readonly planRepost: (postId: string) => Promise<RepostPlan>;
  readonly executeRepost: (postId: string) => Promise<RepostResult>;
}
```

The entry point also exports types `EngagementOptions`, `ScopeCheck`,
`KeywordCandidate`, `CandidateLookup`, `RepostPlan`, `RepostResult`,
`JournalEntry`, `EngagementFailure`, `EngagementFetch`, and error classes
`EngagementConfigError` and `EngagementStateError`.

Options:

| Field | Contract |
| --- | --- |
| `grantedScopes` | Required `readonly string[]`: actual current grants obtained by the parent, not requested OAuth scopes. Never inferred from reply/insights grants. |
| `account` | Optional `{ id: string; token: string }`. Otherwise `readEnv()` supplies `THREADS_USER_ID` and `THREADS_ACCESS_TOKEN`, honoring `SNS_ENV_PATH`. |
| `dataDir` | Optional persistent directory; otherwise `SNS_DATA_DIR`, otherwise `DEFAULT_DATA_DIR` from `src/config/env.ts`. All processes for an account must share this directory. |
| `dailyRepostCap` | Integer 0..3, default 3. Zero disables repost execution. Applies to all executions, manual or automatic; no bypass. |
| `timeoutMs` | Integer 1..30000, default 10000, per HTTP request including body consumption. |
| `fetch` | Optional `(request: Request) => Promise<Response>` HTTP seam; default platform fetch. Fixtures must honor `request.signal`. |
| `now` | Optional millisecond clock, default `Date.now`; useful for deterministic cap tests. |

```ts
import { createThreadsEngagement } from "../engagement";

// Parent obtains these actual scopes from its OAuth/debug-token flow.
const engagement = await createThreadsEngagement({ grantedScopes });
const discovery = await engagement.findKeywordCandidates("생활 정보", 10);
const plan = await engagement.planRepost(explicitPostId);
// Nothing above issues a public write. The parent must deliberately invoke:
// const result = await engagement.executeRepost(explicitPostId);
```

Identifiers must be numeric Threads IDs, not permalinks. Query length is 1..200
characters after requiring nonblank input. Search requests exactly one page
(`RECENT`, `KEYWORD`), with limit 1..25, default 10. It never follows
`paging.next`, retries, or fetches extra pages to replace excluded own posts.
Returned candidates have `id`, `username`, `text`, and `permalink`; absent
text becomes `""`. IDs are deduplicated and own posts are excluded by the
case-insensitive username from `GET /me?fields=id,username`. Search responses
do not provide `owner`. The same identity read verifies that the configured
account ID matches the token before discovery or an executable repost.

`planRepost` checks scopes and a local atomic snapshot only: `planned` is not
proof of token validity, API access, post eligibility, or a reservation.
Execution repeats the checks under the account lock and verifies identity.
The module does not automatically repost discovery results.

## Status contract

All expected results have a `status` discriminant. Times are Unix milliseconds.

| Status | Meaning / operator action |
| --- | --- |
| `scope_ready` | Capability check only: required scopes were supplied. Does **not** mean approved public discovery or successful API access. |
| `missing_permissions` | Scope check includes exact `missingScopes` and `source: "scope_check"` and makes no HTTP requests. Provider rejection has `source: "api"`, HTTP status and optional API code; an empty `missingScopes` means the provider did not identify which permission/app approval failed. |
| `candidates` | At least one valid non-own candidate was observed in this response. `publicAccess: "observed"` is observation, not a claim of app approval. |
| `no_candidates` | `reason: "empty"` or `"own_only"`, empty candidates, `publicAccess: "unverified"`. Neither proves public discovery works or proves the app is unapproved. |
| `planned` | Read-only local preflight; includes `accountId`, `postId`, current `used` and `limit`. |
| `reposted` | Only a successful POST response with a valid repost `id` **and** a committed success journal produces this; includes `accountId`, `postId`, `repostId`. |
| `already_handled` | `entry` contains a previous success or definitive rejection. The same ID will not be submitted again, even after 24 hours. It does not mean a rejected post was reposted. |
| `quota` | Successful completions in rolling 24 hours reached `limit`; `used` and earliest `retryAt` are provided. `retryAt: null` for cap zero. |
| `wait` | `reason`: rate limit, read-side network/server issue, busy journal, or clock rollback. Includes `retryAt`; no internal retry or sleep occurs. A POST rate rejection is still journaled as terminal `rejected` for that post. |
| `uncertain` | A write might have happened, or a durable intent is unresolved. **Do not retry.** An unresolved intent/outcome blocks all new reposts for that account, even after 24 hours. `postId` identifies the blocking entry on subsequent checks. |
| `account_mismatch` | `/me` does not match the configured ID; no public write occurs. Fix parent credentials/account configuration. |
| `account_restricted` | Provider subcode 2207051; includes HTTP status/code/subcode without raw errors. Stop writes and review the account/provider restriction. |
| `api_error` | Definite provider rejection: numeric `httpStatus` and `apiCode` (or null), no raw provider text. A submitted POST rejection is terminal for its ID. |
| `invalid_response` | Malformed read response. A malformed/ambiguous POST response instead becomes `uncertain`. |

Invalid caller configuration/input throws `EngagementConfigError` naming
only the field. Invalid/mismatched/corrupt state and filesystem failures
throw `EngagementStateError` with `reason: "invalid_journal" | "io"`, failing
closed. These errors must not be handled by deleting/resetting the journal
and retrying. A final journal-save failure after POST returns
`uncertain/reason: "journal_write"`; the preceding intent remains protective.
An unexpected thrown transport error also leaves its durable intent intact.
Unlock errors throw a state error; inspect the journal before any retry.
No helper logs credentials, request URLs, provider messages, or raw errors.

## Journal, concurrency, and recovery

State lives at `SNS_DATA_DIR/engagement-<accountId>.json` (or `dataDir`).
The journal also records and validates `accountId`. Successful IDs are
retained indefinitely for duplicate suppression; the rolling cap counts
`completedAt > now - 86_400_000`. Rejected IDs are retained too. Unresolved
entries block the entire account rather than letting unknown successes
escape the cap. Successes at the exact 24-hour boundary expire.

Execution acquires an exclusive sibling directory
`engagement-<accountId>.json.lock`, then reads, checks, writes and fsyncs
`intent` **before** POST. Final state is written to an exclusive mode-0600
temporary file in the same directory, fsynced, atomically renamed, and the
parent directory fsynced. The lock spans the full mutation and completion
write; concurrent callers get `wait/journal_busy`, not a second mutation.
This requires a persistent filesystem supporting atomic same-directory
rename, exclusive directory creation and directory fsync. Separate volumes
or cleared/lost journals cannot provide deduplication across workers.

Timeouts, connection loss, 5xx, transient write errors and invalid success
responses leave `uncertain`; a crash after the intent leaves `intent`.
Stale locks are **never** auto-stolen or expired. For recovery, the parent
operator must first stop every worker for that account, inspect the account
and journal, reconcile whether the repost actually happened, and only then
remove a stale lock. Preserve confirmed successes and their original dates.
Keep unresolved records until independently resolved; never erase them just
to resume. Definitive rejected entries may only be reconsidered by an
explicit operator-reviewed state change after fixing the rejection cause.
There is deliberately no reset, retry, reconciliation API, or speculative
extra endpoint in this unit. Failed temporary journal files are inert and
must never be mistaken for the committed journal.

## Live blockers and parent-owned work

As of October 25, 2026, the parent reports a valid token with
`threads_basic`, `threads_content_publish`, `threads_manage_replies`,
`threads_manage_insights`, `threads_read_replies`, `threads_delete`;
`threads_keyword_search` is missing. The parent's actual keyword probe
returned HTTP 403 / code 10. This module did not perform that live probe.

The parent is adding an explicit `?engagement=1` OAuth upgrade preserving
those six scopes and requesting only `threads_keyword_search`. This module
neither changes OAuth nor assumes the upgrade has shipped. After a new
grant, the parent must pass the refreshed actual scope list. The official
keyword docs distinguish a granted scope from app approval: without app
approval, results can be restricted to the authenticated user's own posts.
Only external candidates in a response establish observed public access.

Explicit reposts require `threads_basic` and `threads_content_publish`,
which the reported token has, but token freshness, per-post eligibility,
provider restrictions and actual live execution remain unverified here.
The parent owns CLI wiring, OAuth, deployment, scheduling and operator
approval for public writes. No real repost, follow, like, reply or other
public write was performed during validation.

Public profile discovery is not needed or called. It separately needs
`threads_profile_discovery` and has the documented public-profile
100-follower minimum; do not request it for this module.

Official contract references:

- https://developers.facebook.com/documentation/threads/keyword-search
- https://developers.facebook.com/documentation/threads/posts/reposts
- https://developers.facebook.com/documentation/threads/threads-profiles
- https://developers.facebook.com/documentation/threads/troubleshooting/debug-access-token

## Isolated validation

Use an injected HTTP fixture, explicit fake credentials, a fresh temporary
data directory and a deterministic clock. Never import `src/integrations/threads-auth.ts`
(it starts the OAuth server) and never use real account credentials in tests.
Exercise the exported functions with fake `/me`, `/keyword_search`, and
`/<postId>/repost` responses, checking disk intent from inside the POST
handler. Required checks are scope rejection without HTTP, actual 403/code10,
own-only/empty honesty, no POST from planning/discovery, account mismatch,
successful duplicate suppression after client recreation, rolling cap,
concurrent execution, and durable uncertainty without retries. Test timeout
by observing `request.signal` abort, not by sleeping.

Typecheck just this unit and its imports with the repository's installed
Bun types and an available TypeScript compiler:

```sh
tsc --noEmit --strict --skipLibCheck --target ESNext --module Preserve \
  --moduleResolution bundler --lib ESNext --types bun src/engagement/engagement.ts
```
