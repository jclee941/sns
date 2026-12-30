# Unified single-VM Cloudflare Container combining the pinned SNS session-browser,
# Bun 1.4.2 runtime, omowright SDK, rendering fonts, authenticated KR proxy bridge,
# and R2 state synchronizer. Build context is the repository root (filtered by Dockerfile.dockerignore).

FROM ghcr.io/jclee941/sns/worker@sha256:03983c867c0c66edd97dff7f879c3fc945ff8c2d315f93fbec021c0226b5d707 AS bun-src
FROM ghcr.io/jclee941/sns/browser-worker@sha256:2e0c0b90bb053f534a1f69c35496ce4c1e626f1d611cdf3f2a45ce6fbd79ce35 AS sdk-src

FROM ghcr.io/jclee941/sns/session-browser@sha256:fc93f8f268d4906ce1f382758da11f79ff5f22d42621bca4363ac7b5390a9b38

USER root
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl fonts-nanum tar tzdata util-linux zstd \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app /opt/sns-cf /data /state /profile /run/sns-seal /run/config/sns /run/secrets/sns /run/sns-cf-secrets

ENV DISPLAY=:99 \
    HOME=/root \
    TZ=Asia/Seoul \
    SNS_DATA_DIR=/data \
    SNS_ENV_PATH=/state/runtime.env \
    SNS_JOB_OUTCOMES_DIR=/data/scheduler-outcomes \
    SNS_CDP_URL=http://127.0.0.1:9222 \
    SNS_OMOWRIGHT_LOADER=/opt/sns-browser/scripts/omowright.mjs \
    SNS_CARD_FONT_PATH=/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf \
    SNS_CARD_SERIF_FONT_PATH=/usr/share/fonts/truetype/nanum/NanumMyeongjo.ttf \
    SNS_THREADS_TRANSPORT=web-api

COPY --from=bun-src /usr/local/bin/bun /usr/local/bin/bun
COPY --from=sdk-src /opt/sns-browser /opt/sns-browser

WORKDIR /app
COPY package.json ./
COPY src ./src

COPY cloudflare/container/proxy-bridge.ts /opt/sns-cf/proxy-bridge.ts
COPY cloudflare/container/r2-state.ts /opt/sns-cf/r2-state.ts
COPY cloudflare/container/standby-server.ts /opt/sns-cf/standby-server.ts
COPY --chmod=0755 cloudflare/container/sns-cf-run.sh /usr/local/bin/sns-cf-run
COPY --chmod=0755 cloudflare/container/entrypoint.sh /usr/local/bin/sns-cf-entrypoint
COPY cloudflare/container/supervisord.conf /etc/supervisor/sns-active.conf
COPY cloudflare/container/supervisord-standby.conf /etc/supervisor/sns-standby.conf

ARG SNS_GIT_SHA=unknown
ARG SNS_BUILT_AT=unknown
RUN set -eu; \
    sha=$(printf '%s' "${SNS_GIT_SHA:-unknown}" | tr -cd 'A-Za-z0-9._-'); \
    built=$(printf '%s' "${SNS_BUILT_AT:-unknown}" | tr -cd 'A-Za-z0-9.:+-'); \
    printf '{"deployedCommit":"%s","builtAt":"%s"}\n' "${sha:-unknown}" "${built:-unknown}" > /etc/sns-build-info.json; \
    chmod 0444 /etc/sns-build-info.json

EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["curl", "--fail", "--silent", "--max-time", "3", "http://127.0.0.1:8790/"]
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/sns-cf-entrypoint"]
