# One Linux release build, on a fast machine: Ubuntu 22.04, the oldest system the app supports, with
# what the krnl-2204 guest has for building (../runner/provision-guest.sh) and GitHub's runner.
# start.sh runs one of these for each build job. A container takes one job and is then deleted.
# Build it from .github/ci: docker build -f build-runner/Dockerfile --build-arg RUST=1.93.1 .
FROM ubuntu:22.04
ARG RUST
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get -o DPkg::Lock::Timeout=300 update -q \
 && apt-get -o DPkg::Lock::Timeout=300 install --no-install-recommends -y -q \
      build-essential ca-certificates curl file git jq libclang-dev libdbus-1-dev libgtk-3-dev libicu-dev \
      libkrb5-3 libssl-dev libwebkit2gtk-4.1-dev libxdo-dev librsvg2-dev zlib1g-dev openssl patchelf pkg-config \
      procps python3 sudo unzip xdg-utils xz-utils zstd \
      gcc-aarch64-linux-gnu libc6-dev-arm64-cross qemu-user-static \
 && useradd -m -u 1000 -s /bin/bash ci \
 && echo 'ci ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/ci
COPY runner/bake-guest.sh /tmp/bake-guest.sh
RUN bash /tmp/bake-guest.sh "$RUST" aarch64-unknown-linux-gnu && rm /tmp/bake-guest.sh
# The same runner as the guests' (RUNNER_VERSION and RUNNER_SHA256 in ../runner/ci-runner.py).
RUN install -d -o ci -g ci /opt/actions-runner /opt/hostedtoolcache \
 && curl -fsSL --retry 5 -o /tmp/runner.tar.gz https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-linux-x64-2.338.2.tar.gz \
 && echo 'baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40  /tmp/runner.tar.gz' | sha256sum -c --strict \
 && runuser -u ci -- tar -xzf /tmp/runner.tar.gz -C /opt/actions-runner && rm /tmp/runner.tar.gz
# Refuses a pull request from a fork before the job's first step. Owned by root.
COPY --chmod=755 runner/job-gate.sh /usr/local/lib/krnl-ci/job-gate.sh
ENV PATH=/home/ci/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/lib/krnl-ci/job-gate.sh \
    RUNNER_TOOL_CACHE=/opt/hostedtoolcache CARGO_INCREMENTAL=0
USER ci
WORKDIR /opt/actions-runner
# The job's one-use registration comes in ACTIONS_RUNNER_INPUT_JITCONFIG.
CMD ["./run.sh"]
