# debian:12, copied by digest into ghcr.io/jclee941/mirror so builds never reach Docker Hub.
# Slim API/control worker image without Chromium or the browser SDK; Bun.WebView rendering workloads
# (sns-review-generate) use docker/render-worker.Dockerfile instead.
FROM ghcr.io/jclee941/mirror/debian@sha256:1d04200c2ece1d4d75a2a6f8e11ebce7d86a2ae28b34bb2c9cbb3ee9f4953e75

HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --retries=3 CMD ["/usr/local/bin/bun", "--version"]
STOPSIGNAL SIGTERM

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates util-linux tzdata \
    && rm -rf /var/lib/apt/lists/*

COPY runtime/bun /usr/local/bin/bun
WORKDIR /app
COPY app ./

ENV SNS_DATA_DIR=/data \
    SNS_ENV_PATH=/state/runtime.env \
    SNS_AUTH_HOST=0.0.0.0 \
    SNS_THREADS_TRANSPORT=web-api \
    HOME=/root \
    TZ=Asia/Seoul

CMD ["bun", "src/engagement/reciprocity-cli.ts", "status"]
