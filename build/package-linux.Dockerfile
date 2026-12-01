ARG RUST_IMAGE=rust:1-bookworm
FROM ${RUST_IMAGE} AS builder
RUN apt-get update && apt-get install -y --no-install-recommends libcap-ng-dev libseccomp-dev python3 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    rustc --version && make -j "$(nproc)" package PACKAGE_PLATFORMS=linux PACKAGE_DIR=/dist

FROM scratch
COPY --from=builder /dist/ /
