# debian:bookworm-slim, copied by digest into ghcr.io/jclee941/mirror so builds never reach Docker Hub.
FROM ghcr.io/jclee941/mirror/debian@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

ENV DEBIAN_FRONTEND=noninteractive DISPLAY=:99 HOME=/profile

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates chromium curl fonts-liberation fonts-noto-cjk \
        nginx novnc openbox supervisor util-linux websockify x11-utils x11vnc xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /profile \
    && chmod 700 /profile \
    && sed -i '/--enable-gpu-rasterization/d' /etc/chromium.d/default-flags

COPY --chmod=0755 entrypoint.sh /usr/local/bin/session-browser
COPY supervisord.conf /etc/supervisor/browser.conf
COPY nginx.conf /etc/nginx/nginx.conf

EXPOSE 6080 9223
HEALTHCHECK --interval=15s --timeout=5s --start-period=45s --retries=3 \
    CMD ["/usr/local/bin/session-browser", "healthcheck"]
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/session-browser"]
CMD ["run"]
