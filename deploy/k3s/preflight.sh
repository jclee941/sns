#!/bin/sh
# Read-only checks run inside the operator pod during the cutover:
#   kubectl -n sns exec sns-operator-0 -c shell -- sh /preflight/preflight.sh state BROWSER_USER_ID USERNAME
#   kubectl -n sns exec sns-operator-0 -c shell -- sh /preflight/preflight.sh browser BROWSER_USER_ID USERNAME
# "state" needs no browser and runs on the copied state before the seal is written.
# "browser" runs once the browser pod is up, before any engagement worker starts.
# Neither writes under /state, /data or the profile, submits a login, or prints a credential.
set -u
mode=${1:-}
want_id=${2:-}
want_user=${3:-}
case "$mode" in state | browser) ;; *) mode= ;; esac
if [ -z "$mode" ] || [ -z "$want_id" ] || [ -z "$want_user" ]; then
  echo "usage: preflight.sh state|browser BROWSER_USER_ID USERNAME" >&2
  exit 64
fi
cd /app || exit 1
fail=0
ok() { printf 'ok    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
expect() {
  if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1: got '$2', want '$3'"; fi
}
bun=/usr/local/bin/bun
value() { sed -n "s/^$1=//p" /state/runtime.env; }

if [ "$mode" = state ]; then
  # src/engagement/persona-collect-cli.ts refuses to run unless these hold exactly.
  expect "process uid" "$(id -u)" "0"
  expect "/state owner and mode" "$(stat -c '%u %a' /state)" "1026 700"
  expect "/state/runtime.env owner and mode" "$(stat -c '%u %a' /state/runtime.env)" "0 600"
  expect "/data owner" "$(stat -c '%u' /data)" "0"
  expect "SNS_CDP_URL" "${SNS_CDP_URL:-unset}" "http://sns-session-browser:9223"

  for path in /state /data /browser-profile; do
    if [ "$(stat -f -c '%T' "$path")" = nfs ]; then bad "$path is on NFS: state must be on the node's disk"
    else ok "$path is on the node's disk"; fi
  done

  # The copy must have been taken after the retired deployment stopped everything, from the account this runbook names.
  expect "Cutover drain receipt in the copy" "$(test -f /state/k3s-cutover.drained && echo present || echo missing)" "present"
  expect "trusted browser user id" "$(value SNS_BROWSER_ACCOUNT_ID)" "$want_id"
  expect "trusted username" "$(value THREADS_USERNAME)" "$want_user"
  expect "automatic original posts" "$(value SNS_EUNJI_AUTO_POSTS_ENABLED)" "false"

  # The shipped lease proof must accept the scheduler's own flock wrapper on the copied lock file.
  /usr/bin/flock -n -E 75 /state/publish.lock "$bun" -e '
    import { assertNativeLease } from "/app/src/engagement/native-history.ts";
    await assertNativeLease({ nativeExchange: {} }, "/state/publish.lock");' 2>/dev/null
  case $? in
    0) ok "inherited publish flock is proven by the shipped check" ;;
    75) ok "publish lock is held by a running job; lease proof skipped" ;;
    *) bad "inherited publish flock proof failed" ;;
  esac
  "$bun" -e '
    import { acquireFileLock } from "/app/src/config/file-lock.ts";
    const lock = await acquireFileLock("/state/runtime.env.flock", { wait: false });
    if (lock === null) process.exit(75);
    await lock.close();' 2>/dev/null
  case $? in
    0) ok "environment writer lock works" ;;
    75) ok "environment writer lock is busy; skipped" ;;
    *) bad "environment writer lock failed" ;;
  esac

  # The copied profile, at rest, must hold a session for the trusted account. No provider request is made.
  cookies=$("$bun" src/integrations/web-session-refresh-cli.ts run 2>/dev/null | "$bun" -e '
    const j = JSON.parse(await Bun.stdin.text());
    console.log(j.reason ? j.status + " " + j.reason : j.status);' 2>/dev/null)
  case "$cookies" in
    unchanged | planned) ok "profile cookies belong to the trusted account ($cookies)" ;;
    *) bad "profile cookies: ${cookies:-unreadable}" ;;
  esac

  base=$(value SNS_LLM_BASE_URL)
  if [ -n "$base" ]; then
    llm=$(SNS_PROBE_URL="$base/models" "$bun" -e '
      try { console.log("http " + (await fetch(process.env.SNS_PROBE_URL, { signal: AbortSignal.timeout(8000) })).status); }
      catch { console.log("unreachable"); }')
    case "$llm" in "http "*) ok "model endpoint answers ($llm)" ;; *) bad "model endpoint unreachable from the pod" ;; esac
  fi

  status=$("$bun" src/engagement/reciprocity-cli.ts status 2>/dev/null | "$bun" -e '
    const j = JSON.parse(await Bun.stdin.text());
    console.log(JSON.stringify({ status: j.status, persona: j.persona, writesPaused: j.writesPaused, retryAt: j.retryAt,
      completed: j.completed, acknowledged: j.acknowledged, commentLiked: j.commentLiked, followedBack: j.followedBack,
      unresolved: j.unresolved !== null }));' 2>/dev/null)
  case "$status" in '{"status":"status"'*) ok "journal status $status" ;; *) bad "read-only journal status failed" ;; esac

  if [ -f /run/sns-seal/cutover.sealed ]; then ok "seal present: workloads may start"
  else ok "seal absent: workloads refuse to start (expected until the copy is verified)"; fi
else
  cdp=$("$bun" -e '
    try {
      const response = await fetch("http://sns-session-browser:9223/json/version", { signal: AbortSignal.timeout(8000) });
      console.log(response.status + " " + new URL((await response.json()).webSocketDebuggerUrl).host);
    } catch { console.log("unreachable"); }')
  expect "DevTools via session-browser Service" "$cdp" "200 sns-session-browser:9223"

  # One fresh read of the logged-in viewer in an owned tab. It never types a credential.
  identity=$("$bun" src/growth/threads-browser-api-cli.ts status 2>/dev/null | "$bun" -e '
    const j = JSON.parse(await Bun.stdin.text());
    console.log(j.status === "ok" ? "ok " + j.browserUserId + " " + j.username : j.status + (j.reason ? " " + j.reason : ""));' 2>/dev/null)
  expect "logged-in account" "${identity:-unreadable}" "ok $want_id $want_user"
fi

if [ "$fail" -eq 0 ]; then printf 'PREFLIGHT_OK %s\n' "$mode"; else printf 'PREFLIGHT_FAILED %s\n' "$mode"; fi
exit "$fail"
