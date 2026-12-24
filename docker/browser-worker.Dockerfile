# debian:12, copied by digest into ghcr.io/jclee941/mirror so builds never reach Docker Hub.
FROM ghcr.io/jclee941/mirror/debian@sha256:1d04200c2ece1d4d75a2a6f8e11ebce7d86a2ae28b34bb2c9cbb3ee9f4953e75

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates util-linux tzdata \
    && rm -rf /var/lib/apt/lists/*

COPY runtime/bun /usr/local/bin/bun
WORKDIR /app
COPY app ./
COPY browser /opt/sns-browser/

ENV SNS_DATA_DIR=/data \
    SNS_ENV_PATH=/state/runtime.env \
    SNS_THREADS_TRANSPORT=web-api \
    SNS_OMOWRIGHT_LOADER=/opt/sns-browser/scripts/omowright.mjs \
    HOME=/tmp \
    TZ=Asia/Seoul

CMD ["bun", "src/engagement/reciprocity-cli.ts", "status"]
