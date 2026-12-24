# Cold verification of one freshly built worker image. The build context is the frozen release input.
# The probe runs inside the image with no network and the input mounted read-only; only its JSON result
# leaves the build. Nothing from here is ever tagged or pushed.
ARG IMAGE=scratch
FROM ${IMAGE} AS probe
ARG VERIFY_ROLE
RUN --network=none --mount=type=bind,target=/frozen,readonly \
    VERIFY_ROLE=${VERIFY_ROLE} /usr/local/bin/bun /frozen/scripts/release/cold-probe.mjs

FROM scratch
COPY --from=probe /tmp/cold-probe.json /cold-probe.json
