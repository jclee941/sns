#!/bin/sh
# Wrapper used by supervisord to inject scoped 0600 env files and route outbound traffic through the local fail-closed proxy bridge.
set -eu

while [ "$#" -gt 0 ]; do
  case "$1" in
    --env-file)
      env_file="${2:?missing env file path}"
      shift 2
      if [ -f "$env_file" ]; then
        while IFS= read -r line || [ -n "$line" ]; do
          case "$line" in
            ""|\#*) continue ;;
            *=*)
              key="${line%%=*}"
              val="${line#*=}"
              case "$key" in
                [A-Za-z_][A-Za-z0-9_]*) export "$key=$val" ;;
              esac
              ;;
          esac
        done < "$env_file"
      fi
      ;;
    *)
      break
      ;;
  esac
done

mode="${1:?usage: sns-cf-run.sh [--env-file path]... <proxy|direct|offline|chrome> [cmd...]}"
shift

wait_for_proxy() {
  for _ in $(seq 1 60); do
    if curl --fail --silent --max-time 3 http://127.0.0.1:8119/health >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo '{"event":"proxy_wait_timeout","reason":"fail_closed"}' >&2
  return 1
}

# Load non-sensitive public runtime config for non-chrome modes (never expose extra envs to Chromium).
load_runtime_config() {
  if [ -f /run/sns-cf-secrets/runtime-config.env ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        ""|\#*) continue ;;
        SNS_PUBLIC_BASE_URL=*|SNS_DEFAULT_LLM_BASE_URL=*|SNS_NO_PROXY_EXTRA=*)
          key="${line%%=*}"
          val="${line#*=}"
          export "$key=$val"
          ;;
      esac
    done < /run/sns-cf-secrets/runtime-config.env
  fi
  export NO_PROXY="127.0.0.1,localhost,sns-session-browser,sns-browser,r2.cloudflarestorage.com,.r2.cloudflarestorage.com,slack.com,.slack.com,api.telegram.org,api.github.com${SNS_NO_PROXY_EXTRA:+,$SNS_NO_PROXY_EXTRA}"
  export no_proxy="$NO_PROXY"
}

case "$mode" in
  proxy)
    wait_for_proxy
    load_runtime_config
    export HTTP_PROXY="http://127.0.0.1:8118"
    export HTTPS_PROXY="http://127.0.0.1:8118"
    export http_proxy="$HTTP_PROXY"
    export https_proxy="$HTTPS_PROXY"
    export SNS_SAFE_HTTP_PROXY="http://127.0.0.1:8118"
    exec "$@"
    ;;
  direct)
    load_runtime_config
    unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy SNS_SAFE_HTTP_PROXY
    exec "$@"
    ;;
  offline)
    export HTTP_PROXY="http://127.0.0.1:1"
    export HTTPS_PROXY="http://127.0.0.1:1"
    export http_proxy="$HTTP_PROXY"
    export https_proxy="$HTTPS_PROXY"
    export SNS_SAFE_HTTP_PROXY="http://127.0.0.1:1"
    export NO_PROXY=""
    export no_proxy=""
    exec "$@"
    ;;
  chrome)
    wait_for_proxy
    timeout 30 sh -c 'until xdpyinfo >/dev/null 2>&1; do sleep 0.1; done'
    export DBUS_SESSION_BUS_ADDRESS=unix:path=/dev/null
    export HOME=/profile
    unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy SNS_SAFE_HTTP_PROXY NO_PROXY no_proxy SNS_PUBLIC_BASE_URL SNS_DEFAULT_LLM_BASE_URL SNS_NO_PROXY_EXTRA
    exec /usr/lib/chromium/chromium \
      --proxy-server="socks5://127.0.0.1:1080" \
      --proxy-bypass-list="127.0.0.1;localhost;sns-session-browser;sns-browser;<-loopback>" \
      --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE sns-session-browser , EXCLUDE sns-browser" \
      --force-webrtc-ip-handling-policy=disable_non_proxied_udp \
      --enforce-webrtc-ip-permission-check \
      --disable-dev-shm-usage \
      --disable-gpu \
      --disable-gpu-compositing \
      --disable-gpu-rasterization \
      --disable-software-rasterizer \
      --no-zygote \
      --mute-audio \
      --disable-features=AudioServiceOutOfProcess \
      --log-level=3 \
      --no-sandbox \
      --no-first-run \
      --no-default-browser-check \
      --password-store=basic \
      --remote-debugging-address=127.0.0.1 \
      --remote-debugging-port=9222 \
      --user-data-dir=/profile \
      --window-size=1440,900 \
      --start-maximized \
      about:blank
    ;;
  *)
    echo "unknown mode: $mode" >&2
    exit 64
    ;;
esac
