# Runs the suites that drive a real browser inside the freshly built API worker image, so they use the
# Chromium, the fonts and the Bun that ship; the runner has no browser. The build context is the repository
# (see the .dockerignore beside this file), mounted writable for the run only, and "sdk" is the staged browser
# SDK. Only the one-line result leaves the build; nothing from here is ever tagged or pushed.
#
# Mount the staged browser SDK at the standard /opt/sns-browser path and symlink Chromium to
# /usr/bin/google-chrome for suites that spawn the local browser executable.
ARG IMAGE=scratch
FROM ${IMAGE} AS suites
ARG SUITES
RUN --network=none --mount=type=bind,target=/repo,rw \
    --mount=type=bind,from=sdk,target=/opt/sns-browser \
    ln -s /usr/bin/chromium /usr/bin/google-chrome \
    && cd /repo && env -u SNS_ENV_PATH -u SNS_DATA_DIR SNS_OMOWRIGHT_LOADER=/opt/sns-browser/scripts/omowright.mjs \
    /usr/local/bin/bun scripts/release/run-suites.mjs --shards 4 --timeout 120000 ${SUITES} \
    && echo PASS > /tmp/browser-suites.result

FROM scratch
COPY --from=suites /tmp/browser-suites.result /browser-suites.result
