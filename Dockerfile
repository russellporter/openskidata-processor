# Multi-stage build for OpenSkiData Processor

# Build Tippecanoe first (most expensive, least likely to change)
FROM debian:trixie-slim AS tippecanoe-builder

ENV TIPPECANOE_VERSION=2.78.0

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y \
    build-essential \
    git \
    pkg-config \
    zlib1g-dev \
    libsqlite3-dev

RUN git clone --branch ${TIPPECANOE_VERSION} --single-branch --depth 1 \
    https://github.com/felt/tippecanoe.git /tmp/tippecanoe

WORKDIR /tmp/tippecanoe
RUN make -j$(nproc) && make install

# Rust toolchain + native build dependencies
FROM debian:trixie-slim AS rust-base

ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH \
    RUST_VERSION=1.97.0

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y \
    build-essential \
    ca-certificates \
    cmake \
    curl \
    libgeos-dev \
    libsqlite3-dev \
    pkg-config

RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --profile minimal \
        --default-toolchain ${RUST_VERSION} \
        --component rustfmt --component clippy \
    && chmod -R a+w ${RUSTUP_HOME} ${CARGO_HOME} \
    && rustc --version && cargo --version

# Development stage: Rust toolchain + Tippecanoe
FROM rust-base AS development

COPY --from=tippecanoe-builder /usr/local/bin/tippecanoe /usr/local/bin/tippecanoe
COPY --from=tippecanoe-builder /usr/local/bin/tile-join /usr/local/bin/tile-join

WORKDIR /app
RUN mkdir -p data

CMD ["sleep", "infinity"]

# Build the release binary
FROM rust-base AS rust-builder

WORKDIR /app/rust
COPY rust/ .
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/app/rust/target,sharing=locked \
    cargo build --release -p osd-cli \
    && cp target/release/openskidata /usr/local/bin/openskidata

# Production stage: Rust binary + Tippecanoe only
FROM debian:trixie-slim AS production

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libgeos-c1t64 \
    libsqlite3-0 \
    zlib1g \
    && rm -rf /var/lib/apt/lists/*

COPY --from=tippecanoe-builder /usr/local/bin/tippecanoe /usr/local/bin/tippecanoe
COPY --from=tippecanoe-builder /usr/local/bin/tile-join /usr/local/bin/tile-join
COPY --from=rust-builder /usr/local/bin/openskidata /usr/local/bin/openskidata

WORKDIR /app
RUN mkdir -p data
COPY run.sh /app/run.sh
RUN chmod +x /app/run.sh

CMD ["openskidata", "run"]
