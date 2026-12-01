ARG RUST_IMAGE=rust:1-bookworm
FROM node:24-bookworm AS node
FROM ${RUST_IMAGE} AS builder
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /opt/npm
RUN node /opt/npm/bin/npm-cli.js install --global --prefix /usr/local pnpm@11.1.3
RUN apt-get update && apt-get install -y --no-install-recommends libcap-ng-dev libseccomp-dev python3 fakeroot ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    rustc --version && make -j "$(nproc)" package PACKAGE_PLATFORMS=linux PACKAGE_DIR=/dist

FROM scratch
COPY --from=builder /dist/ /
