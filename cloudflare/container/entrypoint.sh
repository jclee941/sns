#!/bin/sh
set -eu

umask 077

MODE="${SNS_CF_MODE:-standby}"

# Resolve legacy K3s internal DNS names locally when /etc/hosts is writable (best-effort).
if ! grep -q "sns-session-browser" /etc/hosts 2>/dev/null; then
  (printf '\n127.0.0.1 sns-session-browser sns-browser\n' >> /etc/hosts) 2>/dev/null || \
    echo '{"event":"hosts_append_skipped","reason":"not_writable"}'
fi

# Isolate injected secrets into scoped 0600 env files and unset them before supervisord
# so Chromium and unrelated workers never inherit R2, proxy, Partners, or public-data keys.
SECRET_DIR=/run/sns-cf-secrets
mkdir -p "$SECRET_DIR"
chmod 700 "$SECRET_DIR"

write_scoped_env() {
  out="$1"
  shift
  : > "$out"
  chmod 600 "$out"
  for key in "$@"; do
    eval "val=\${$key:-}"
    if [ -n "$val" ]; then
      printf '%s=%s\n' "$key" "$val" >> "$out"
    fi
  done
}

write_scoped_env "$SECRET_DIR/proxy.env" \
  SNS_UPSTREAM_PROXY_HOST \
  SNS_UPSTREAM_PROXY_SOCKS_PORT \
  SNS_UPSTREAM_PROXY_HTTP_PORT \
  SNS_UPSTREAM_PROXY_USER \
  SNS_UPSTREAM_PROXY_PASS

write_scoped_env "$SECRET_DIR/r2.env" \
  R2_ACCOUNT_ID \
  R2_BUCKET \
  R2_PREFIX \
  R2_ACCESS_KEY_ID \
  R2_SECRET_ACCESS_KEY

write_scoped_env "$SECRET_DIR/coupang.env" \
  COUPANG_PARTNERS_ACCESS_KEY \
  COUPANG_PARTNERS_SECRET_KEY \
  SNS_DEAL_CHANNEL_ID

write_scoped_env "$SECRET_DIR/public-data.env" \
  DATA_GO_KR_SERVICE_KEY

write_scoped_env "$SECRET_DIR/runtime-config.env" \
  SNS_PUBLIC_BASE_URL \
  SNS_DEFAULT_LLM_BASE_URL \
  SNS_NO_PROXY_EXTRA

write_scoped_env "$SECRET_DIR/t3-defect.env" \
  SNS_T3_DEFECT_WEBHOOK_ENABLED \
  SNS_T3_DEFECT_WEBHOOK_URL \
  SNS_T3_DEFECT_WEBHOOK_SECRET

unset \
  SNS_UPSTREAM_PROXY_HOST \
  SNS_UPSTREAM_PROXY_SOCKS_PORT \
  SNS_UPSTREAM_PROXY_HTTP_PORT \
  SNS_UPSTREAM_PROXY_USER \
  SNS_UPSTREAM_PROXY_PASS \
  R2_ACCOUNT_ID \
  R2_BUCKET \
  R2_PREFIX \
  R2_ACCESS_KEY_ID \
  R2_SECRET_ACCESS_KEY \
  COUPANG_PARTNERS_ACCESS_KEY \
  COUPANG_PARTNERS_SECRET_KEY \
  DATA_GO_KR_SERVICE_KEY \
  SNS_DEAL_CHANNEL_ID \
  SNS_PUBLIC_BASE_URL \
  SNS_DEFAULT_LLM_BASE_URL \
  SNS_NO_PROXY_EXTRA \
  SNS_T3_DEFECT_WEBHOOK_ENABLED \
  SNS_T3_DEFECT_WEBHOOK_URL \
  SNS_T3_DEFECT_WEBHOOK_SECRET

# Create REAL directories (never symlinks) because file-lock.ts (O_NOFOLLOW),
# browser-login-config.ts, core-storage.ts, and preflight.sh reject symlinks.
mkdir -p \
  /data/media \
  /data/browser-stage \
  /data/graph-stage \
  /data/drafts \
  /data/scheduler-outcomes \
  /state/locks \
  /state/activity-report \
  /state/review-buttons \
  /state/review-generation \
  /state/publish.queue \
  /profile \
  /run/sns-seal \
  /run/config/sns \
  /run/secrets/sns
chmod 755 /data/media /data/browser-stage /data/graph-stage

if [ "$MODE" = "standby" ]; then
  echo '{"event":"cf_entrypoint","mode":"standby"}'
  exec /usr/bin/supervisord -c /etc/supervisor/sns-standby.conf
fi

if [ "$MODE" != "active" ]; then
  echo '{"event":"refused","reason":"invalid_cf_mode"}' >&2
  exit 64
fi

echo '{"event":"cf_entrypoint","mode":"active","step":"restore_start"}'
RESTORE_PID=""
trap 'trap "" TERM INT; [ -n "$RESTORE_PID" ] && { kill -TERM "$RESTORE_PID" 2>/dev/null || true; wait "$RESTORE_PID" 2>/dev/null || true; }; exit 143' TERM INT
/usr/local/bin/sns-cf-run --env-file "$SECRET_DIR/r2.env" direct /usr/local/bin/bun /opt/sns-cf/r2-state.ts restore @container &
RESTORE_PID=$!
wait "$RESTORE_PID"
trap - TERM INT

# Expose /state/locks at /locks (scheduler.ts deal-generate locks /locks/deal-generation.lock).
if [ ! -e /locks ]; then
  mkdir -p /locks
  if ! mount --bind /state/locks /locks 2>/dev/null; then
    rmdir /locks
    ln -s /state/locks /locks
  fi
fi

# /browser-profile is only used as a fallback when SNS_SESSION_BROWSER_PROFILE is unset.
if [ ! -e /browser-profile ]; then
  ln -s /profile /browser-profile
fi

if [ ! -f /run/sns-seal/cutover.sealed ]; then
  echo '{"event":"refused","reason":"state_not_sealed"}' >&2
  exit 78
fi

echo '{"event":"cf_entrypoint","mode":"active","step":"supervisord_start"}'
/usr/bin/supervisord -c /etc/supervisor/sns-active.conf &
SUP_PID=$!

shutdown() {
  trap '' TERM INT
  echo '{"event":"cf_entrypoint","step":"shutdown_start"}'
  kill -TERM "$SUP_PID" 2>/dev/null || true
  wait "$SUP_PID" 2>/dev/null || true
  echo '{"event":"cf_entrypoint","step":"final_r2_flush"}'
  /usr/local/bin/sns-cf-run --env-file "$SECRET_DIR/r2.env" direct /usr/local/bin/bun /opt/sns-cf/r2-state.ts flush @container || true
  exit 0
}

trap shutdown TERM INT
STATUS=0
wait "$SUP_PID" || STATUS=$?
echo "{\"event\":\"cf_entrypoint\",\"step\":\"supervisord_exited\",\"status\":$STATUS}"
/usr/local/bin/sns-cf-run --env-file "$SECRET_DIR/r2.env" direct /usr/local/bin/bun /opt/sns-cf/r2-state.ts flush @container || true
exit "$STATUS"
