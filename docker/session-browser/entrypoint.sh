#!/bin/sh
set -eu

wait_for_x() {
    timeout 30 sh -c 'until xdpyinfo >/dev/null 2>&1; do sleep 0.1; done'
}

case "${1:-run}" in
    run)
        umask 077
        mkdir -p /profile
        chmod 700 /profile
        exec 9>/profile/.owner.lock
        flock -n 9 || exit 75
        # Only this container owns the profile; retain the database and remove stale host-specific links.
        rm -f /profile/SingletonLock /profile/SingletonSocket /profile/SingletonCookie
        exec /usr/bin/supervisord -c /etc/supervisor/browser.conf
        ;;
    chrome)
        wait_for_x
        # No system bus in the container: point dbus at a dead socket so Chromium stops logging connect errors.
        export DBUS_SESSION_BUS_ADDRESS=unix:path=/dev/null
        # Xvfb has no hardware GPU; disable GPU/SwiftShader compositing+rasterization and start on about:blank so an
        # idle home feed + software WebGL rasterizer cannot burn multiple CPU cores (workers open/close tabs via CDP).
        #  --no-zygote: with --no-sandbox the zygote only tries to raise OOM scores and fails with Permission denied.
        #  --mute-audio, --disable-features=AudioServiceOutOfProcess: no sound device, avoids ALSA probe errors.
        #  --log-level=3: stderr carries fatal Chromium messages only.
        exec /usr/bin/chromium \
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
    window-manager)
        wait_for_x
        exec /usr/bin/openbox
        ;;
    vnc)
        wait_for_x
        exec /usr/bin/x11vnc -display "$DISPLAY" -forever -shared \
            -nopw -listen 127.0.0.1 -rfbport 5900
        ;;
    healthcheck)
        xdpyinfo -display "$DISPLAY" >/dev/null 2>&1
        curl --fail --silent --max-time 2 http://127.0.0.1:9223/json/version >/dev/null
        curl --fail --silent --max-time 2 http://127.0.0.1:6080/vnc.html >/dev/null
        ;;
    *)
        printf 'Usage: session-browser {run|chrome|window-manager|vnc|healthcheck}\n' >&2
        exit 64
        ;;
esac
