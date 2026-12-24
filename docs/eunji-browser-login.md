# Eunji browser login

This Eunji-only adapter owns one SDK tab, not Chrome or its profile. It supports
the observed Threads direct username/password form. It never logs out, clears
cookies, switches accounts, selects Instagram SSO, resets a password, or handles
an unobserved MFA control. No production configuration or schedule is changed by
shipping this code.

## Protected operational file

Use the existing trusted Eunji `SNS_ENV_PATH` file. There is no second credential
path, command-line password, ambient credential fallback, or OAuth-token fallback.
Keep the file a regular, single-link file owned by the worker or root, with no
group/other permission bits (normally mode `0600`). Its canonical absolute path
must contain no symlinks. Ancestors must be worker/root-owned and not writable by
other users, except sticky temporary-directory ancestors used by isolated tests.
The file is bounded to 64 KiB. Do not put credentials in this guide or shell
history.

The operational file uses the existing literal `KEY=value` parser: values are
not shell-expanded or unquoted. Provision actual values securely, not example or
placeholder credentials.

| Field name | Meaning |
| --- | --- |
| `SNS_PERSONA` | Must explicitly select Eunji. |
| `THREADS_USERNAME` | Trusted expected Threads username; must match Eunji's existing persona binding. |
| `THREADS_USER_ID` | Existing official app/journal account namespace; unchanged by login. |
| `SNS_BROWSER_ACCOUNT_ID` | Operator-confirmed positive numeric **website viewer** ID; required independently of the app ID. |
| `SNS_EUNJI_AUTO_LOGIN_ENABLED` | Exact `true` in the operational file enables the optional browser-only executing worker preflight. Absent/other values disable it. Process configuration can disable, never enable it alone. |
| `SNS_EUNJI_LOGIN_INPUT_REVISION` | Positive safe integer controlled by the operator. Increase deliberately to rearm an unresolved/rejected input attempt, not after verified success or ordinary session expiration. Never derive it from a password. |
| `SNS_EUNJI_LOGIN_USERNAME` | Actual direct-login username, phone, or email. Required only when the confirmed form needs credentials; not inferred from the persona. |
| `SNS_EUNJI_LOGIN_PASSWORD` | Actual direct-login password. Required only at that same boundary. |

Existing `SNS_DATA_DIR`, `SNS_CDP_URL`, and `SNS_OMOWRIGHT_LOADER` retain their
runtime meanings. Existing workflow grants, provider restrictions, cooldowns,
quarantines, and review policy are not authentication grants.

## Commands

Run in the already configured Eunji runtime, with its existing operational file
and durable data directory:

```bash
bun src/engagement/browser-login-cli.ts status
bun src/engagement/browser-login-cli.ts ensure
bun src/engagement/browser-login-cli.ts ensure --execute
bun src/engagement/reciprocity-cli.ts run --execute --browser-only --all-interactions --limit 10
```

`status` observes only. `ensure` without `--execute` reports a plan and opens no
transport. Explicit `ensure --execute` can authenticate but never executes an SNS
effect. It honors write pauses, non-exempt provider holds, unresolved history and
cooldown. The known API-access hold is not cleared or bypassed for API use.
For manual authentication, quiesce unrelated profile users and retain the
deployment's existing shared publish-lock procedure; the adapter also takes the
existing cross-process reciprocity account lock, without reclaiming it by age.

An enabled executing browser-only reciprocity run performs preflight **after**
review/workflow authorization, provider holds, unresolved-history decisions
(including only the existing comment-first resumable exception), and cooldown.
Only `ready` permits the existing effect adapter to be constructed. Its trusted
web ID is passed separately; journal ownership remains the app ID. Reciprocity
`status` and `quarantine`, dry runs, disabled/ambient-only opt-ins and Jieun never
perform automatic login.

## Outcomes and attempt ownership

Fresh matching username **and** website viewer ID are the sole `ready` proof.
A healthy session never reads credentials. Executing ensure may reconcile an
existing reserved auth attempt; observation-only status never changes it.
A different identity stops before credential access. Missing modules,
missing viewer, hydration failure, unknown controls and generic browser errors
are not evidence of logout.

An anonymous public profile may stay at the expected `/@username` route instead
of redirecting. Only its affirmative visible Follow **and** Mention anchors,
each pointing to first-party `/login`, permit read-only navigation to the known
`https://www.threads.com/login` route. Neither anchor is clicked; this performs
no Follow operation. Conflicting viewer identity stops first. Missing modules
or viewer without that gate remain unavailable. After navigation the adapter
independently rechecks origin, identity and the unique direct form; the public
gate never authorizes credential retrieval by itself. Status may observe this
read-only route but still cannot fill, submit or rearm attempt state.

Only the current first-party `/login` route plus unique visible observed controls
permits lazy credential retrieval. The adapter rechecks the route and controls
before each secret fill and before the exact normal `Log in` click. It registers
navigation/DOM subscriptions before that single click, blocks cross-origin
document navigation, and reads no input values, cookies, tokens, snapshots,
request bodies or response bodies.

`needs_input` identifies missing/unsafe inputs, unsupported form, challenge, or an
unresolved/rejected input revision. `rejected`, `unexpected_redirect`, `uncertain`,
`identity_mismatch`, `busy` and `unavailable` are distinct non-ready stops. An
observed visible post-submit alert is a rejection signal, not a parsed provider
message. Unknown SSO/MFA paths require an operator handoff; no controls are guessed.

Before any fill, an atomic synced `browser-login-APP_ACCOUNT_ID.json` reservation
records only expected identities, the nonsecret input revision and outcome
`reserved`. Rejection, filling failure, timeout and process loss leave it reserved:
a fresh controller cannot repeat that revision. Only fresh matching username
and web ID under executing ensure mark it `verified`, atomically under the same
account lock. This also reconciles a prior uncertain attempt without credentials.
A later ordinary expiration after verified success may log in automatically with
the same valid inputs/revision; every new attempt first becomes reserved again.
Status can observe ready but cannot rearm uncertainty. Legacy records without an
outcome remain reserved. Otherwise inspect the situation and increase the operator
revision deliberately. Do not delete the guard, reclaim a stale account lock, or
wipe social-effect history to force a retry. Corruption fails closed. This state
is separate from reciprocity journals and provider holds.

## Evidence boundary

The automated suites use actual installed SDK locators, an isolated temporary
Chrome profile and intercepted first-party HTML; DNS cannot reach external
destinations. They exercise a complete synthetic direct-form exchange and
non-ready guards, not a real account login. Delayed same-document completion is
released by an exact post-submit inspection gate; the actual DOM binding must
notify the host before readiness can be proven.
The cold-profile fixture also stays on the public route with no password textbox
until the adapter explicitly navigates; it does not manufacture a redirect.

Earlier read-only operational evidence observed a healthy persisted Eunji
session. Website and official app IDs are different namespaces; neither observed
live ID is a source default. The main session subsequently registered the supplied
credentials through stdin in the protected operational file, initialized its input
revision, and left auto-login disabled (presence metadata only). This implementation
node did not read that file/profile, activate anything, or perform a fresh real
credential login. **A fresh real credential login remains unperformed**. Confirm
the intended binding and existing operational grants before any separately
authorized live execution. An encountered SSO/MFA/checkpoint still needs an
authorized human/provider handoff.
