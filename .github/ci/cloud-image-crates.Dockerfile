# syntax=docker/dockerfile:1.7
#
# Carries the crates.io crates that krnl/Dockerfile.cloud compiles from main's image check to a pull
# request's (.github/workflows/krnl-cloud-image.yml). Nothing here is in any image.
#
# Both targets use the cache mounts of that file's `cargo build`, so they work only on the same builder.
# Never build them with --no-cache: BuildKit then gives them new, empty mounts.

# The image build's own base, so fetching it here is not extra work.
ARG RUST_VERSION=1.93.1
FROM rust:${RUST_VERSION}-bookworm AS base

# Put crates.tar, from the build context, where the build looks.
FROM base AS load
RUN --mount=type=bind,target=/in \
    --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/krnl/target \
    tar -xf /in/crates.tar -C /

# Take them after a build. What is compiled from this repository (our crates and krnl/vendor) stays
# behind: cargo judges those by file times, so a pull request must always compile its own.
FROM base AS pack
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/krnl/target \
    cd / \
 && test -d src/krnl/target/release/deps \
 && find usr/local/cargo/registry/index usr/local/cargo/registry/cache src/krnl/target \
      \( -name '*krnl*' -o -name '*dbus[-_]secret[-_]service*' \) -prune -o -print0 > /tmp/files \
 && tar --null --no-recursion -T /tmp/files -cf /crates.tar

FROM scratch AS save
COPY --from=pack /crates.tar /
