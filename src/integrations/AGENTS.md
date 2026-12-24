# THREADS TRANSPORT, OAUTH AND AUTH SERVER

## OVERVIEW

Graph and authenticated-web HTTP clients, OAuth/token lifecycle, the `sns.example.com` auth server (OAuth callback, one-time media, webhooks, desktop proxy) and a read-only MCP server; score 10 (22 files, 3.4k LOC, none over 300: largest `coupang-partners-api.ts` 285, `public-data.ts` 284, `threads-http.ts` 282, `threads-oauth.ts` 270; `threads-http.ts` imported by 36 files, `threads-session.ts` 25; credential-mutating boundary), distinct domain.

## Code Review Rules

- **OAuth and token-refresh safety:** Keep OAuth state single-use with 15-minute expiry and fixed persona/namespace binding, verify live identity before writing credentials atomically at mode `0600` (preserving unrelated keys), and never commit or replay a token refresh whose outcome is `unknown`.
- **Media, webhook, and MCP boundaries:** Verify `/media/once/` rejects expired or hash-mismatched files and never serves private autonomous copies, HMAC-verified webhook payloads act only as candidate hints (never reply text, identity, or effect authority), and MCP tools remain strictly read-only.

## WHERE TO LOOK

| Concern | File | Boundary |
| --- | --- | --- |
| Auth server entry | `threads-auth.ts` | `createAuthServer`; `SNS_AUTH_PORT` (8790) / `SNS_AUTH_HOST` (127.0.0.1); serves OAuth, `/media/once/:name`, webhooks, desktop proxy and the LAN-only `/models` switch (`model-settings-http.ts`) |
| OAuth flow | `threads-oauth.ts`, `threads-oauth-provider.ts` | Single-use callback state, provider exchange, verified identity, persona binding, atomic credential write (resets Eunji `SNS_THREADS_REFRESH_STATE` to `observed` and clears stale candidate keys) |
| Graph HTTP client | `threads-http.ts` | `createThreadsHttp`: identity, permissions, own posts, replies, containers, followers; typed `ThreadsHttpResult` |
| Legacy Graph helpers | `threads.ts` | Publishing limits, scopes, identity, token refresh against `~/.env`; records `meta_activity_restriction_2207051` pause |
| Account runtime | `threads-account-runtime.ts` | Binds env/paths/identity per operation; honors `SNS_WRITES_PAUSED`/`_REASON`; read intent is GET-only to `graph.threads.com` |
| Token renewal | `threads-token-refresh.ts`, `threads-token-refresh-state.ts` | Phased state (`observed`→`committed`, `unknown`, `rejected`) bound to credential revision; exit 75 when busy |
| Web session | `threads-session.ts`, `chrome-session.ts`, `web-session-refresh-cli.ts`, `threads-web-bootstrap.ts` | Protected session file per web account; refresh exports from the browser profile under the publish flock |
| Authenticated web HTTP | `threads-web-http.ts` | Session-bound `read`/`graphql` with 30 s default timeout; consumed by `../engagement/web-api*.ts` |
| One-time media | `one-time-media.ts` | `graph-stage` dir, 15-minute TTL; serves only unexpired, hash-matching JPEG/PNG (`no-store`, else 404); callers clear the stage |
| Webhooks | `threads-webhook.ts`, `threads-webhook-inbox.ts` | `x-hub-signature-256` HMAC with `THREADS_APP_SECRET`; inbox keeps consumed receipts 14 days; data supplies candidates, never authority |
| MCP read server | `threads-mcp.ts`, `threads-mcp-server.ts`, `threads-mcp-runtime.ts`, `threads-mcp-stdio.ts` | Read-only `whoami`/`get_posts`/`get_post`/`get_replies` protocol state machine (`threads-mcp-server.ts`) and stdio entrypoint (`threads-mcp.ts`); 64 KiB input / 1 MiB output frames |
| Desktop proxy | `browser-proxy.ts` | Password-hash-gated proxy to `SNS_SESSION_DESKTOP_URL` |
| Coupang Partners Open API | `coupang-partners-api.ts` | HMAC `CEA` search, deeplinks and read-only reports; keys and optional `SNS_DEAL_CHANNEL_ID` only from process env; closed `PartnersApiError` reasons; per-endpoint 429 backoff in a caller-owned state file |
| Notification transport | `notify/{index,types,telegram,slack,telegram-format,slack-format}.ts` | Leaf Telegram/Slack HTTP transport & Block Kit/HTML notice formatters shared by `reporting/`, `runtime/health*`, and `review/` |
| Image generation client | `image-gen.ts` | Reference-bound and text-only Flow/Nano Banana image generation (`review/review-image.ts` re-exports for compatibility) |
| Safe HTTP & bounded reads | `safe-http.ts`, `http-utils.ts` | DNS-pinned SSRF-safe public IPv4 HTTPS GET (`pinnedHttpsGet`) + `readBoundedBytes` / `parseRetryAfterMs` shared by `post-images.ts`, `card-news-article.ts`, `deal-card.ts`, `image-gen.ts`, and `llm-client.ts` |
| Korean public data portal | `public-data.ts` | Read-only ApplyHome announcements and models, Government24 benefits and MOLIT apartment trades; process-env credentials and bounded pagination with closed failures |

## CONVENTIONS

- OAuth state expires after 15 minutes; provider requests have a 15-second timeout and no retry. `engagement=1` adds `threads_keyword_search` to baseline login scopes.
- OAuth paths and the persona binding are fixed: Eunji's runtime refuses other personas; Jieun binds `SNS_ACCOUNT_NAMESPACE=app` and refuses `SNS_BROWSER_ACCOUNT_ID` or a foreign prior user ID.
- Credential writes go through `../config/env.ts`: verified identity first, unrelated keys preserved, mode `0600`.
- Token renewal and web-session refresh run from `JOBS` under `/state/publish.lock`; renewal refuses while writes are paused.
- Graph (app user ID) and web (`SNS_BROWSER_ACCOUNT_ID`) identities are separate namespaces; one never proves the other.

## ANTI-PATTERNS

- Do not start `threads-auth.ts` unintentionally in tests: pass explicit `envPath`/`dataDir` to `createAuthServer` or spawn it as a child process with isolated env paths.
- Do not replay OAuth callback URLs or overwrite unrelated environment keys during credential replacement.
- Do not commit a renewed token whose state is `unknown`; an uncertain exchange stays unknown until observed.
- Never let webhook payloads supply reply text, identity or effect authority.
- Never serve staged media past its TTL or when bytes no longer match the manifest hash; never stage private autonomous copies here.
- MCP tools never write: no publish, reply or credential path behind them.
