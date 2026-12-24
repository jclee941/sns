# Pinned amd64 manifest of ghcr.io/jclee941/sns/session-browser@sha256:64a22ce7f2694c65db2589f16125342195371ac2f38a495974d64c8f596ba709
# (debian:bookworm-slim + chromium + fonts-noto-cjk). Dedicated rendering worker image for Bun.WebView
# card-news, deal-card, and webtoon generation (sns-review-generate) and in-image browser test suites.
FROM ghcr.io/jclee941/sns/session-browser@sha256:454cf4c8754895f9d3ee87b66f887664c54f8798b83e9259ad8d0d5a7ba9c76e

# Drop the session-browser runtime contract; this image is the render worker, not the desktop browser.
# ExposedPorts 6080/9223 are inherited metadata only (Dockerfiles cannot remove them); nothing listens or publishes there.
ENTRYPOINT []
HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --retries=3 CMD ["/usr/local/bin/bun", "--version"]
STOPSIGNAL SIGTERM
ENV DEBIAN_FRONTEND= \
    DISPLAY= \
    HOME=/root

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates util-linux tzdata fonts-nanum \
    && rm -rf /var/lib/apt/lists/* /profile

COPY runtime/bun /usr/local/bin/bun
WORKDIR /app
COPY app ./

ENV SNS_DATA_DIR=/data \
    SNS_ENV_PATH=/state/runtime.env \
    SNS_AUTH_HOST=0.0.0.0 \
    SNS_THREADS_TRANSPORT=web-api \
    SNS_CARD_FONT_PATH=/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf \
    SNS_CARD_SERIF_FONT_PATH=/usr/share/fonts/truetype/nanum/NanumMyeongjo.ttf \
    TZ=Asia/Seoul

CMD ["bun", "src/engagement/reciprocity-cli.ts", "status"]
