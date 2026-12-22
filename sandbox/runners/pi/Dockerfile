# syntax=docker/dockerfile:1.7
#
# Appstrate MCP Runner — Pi
#
# The docker-mode runner for `server.type: "pi"` integrations: a Bun runner
# that carries the Pi coding-agent SDK at the version the repository pins (the
# root `package.json`), plus the command-line tools and the Python venv an agent
# finds in its sandbox (`agent-tools.sh`). The server's code imports the SDK; it
# never runs the agent loop.
#
# The entrypoint is `bun --no-install`: Bun installs nothing at run time,
# every import resolves against the archive, then against the SDK's `/opt/pi/node_modules`. Bun walks
# up from the real path of the importing file, so `/bundle`, where the sidecar copies the server, is
# a link to `/opt/pi/bundle`. The SDK is not at `/node_modules`, which would serve too: npm walks up
# from the workspace the same way, and `npm install` there would take `/` for its project.
#
# Spawned by the sidecar (`sandbox/sidecar/integration-runtime-adapter-docker.ts`)
# like every runner: `docker create`, `docker cp` of the bundle into `/bundle`,
# `docker start -ai`. A runner that provides the workspace has the workspace
# volume mounted and set as its working directory by the sidecar.
#
# Build from the repository root (the SDK pin is read from its `package.json`):
#
#   docker build \
#     -t appstrate-mcp-runner-pi:latest \
#     -f sandbox/runners/pi/Dockerfile \
#     .

# Bun at the repository's `packageManager` version, like the sidecar: the server and the SDK it
# imports run on the Bun the repository is tested with (`scripts/test/bun-version-pins.test.ts`).
ARG RUNTIME_IMAGE=oven/bun:1.4.2-alpine

# ── Stage 1 — install the pinned SDK ───────────────────────────────
FROM ${RUNTIME_IMAGE} AS sdk

WORKDIR /opt/pi
COPY package.json /tmp/root-package.json
# The SDK at the root pin, with the root's overrides of its `@earendil-works/*` siblings, so the
# runner resolves the same SDK graph the platform's run loop does.
RUN bun -e ' \
      const root = await Bun.file("/tmp/root-package.json").json(); \
      const sdk = "@earendil-works/pi-coding-agent"; \
      const version = root.devDependencies?.[sdk] ?? root.dependencies?.[sdk]; \
      if (!version) throw new Error(`${sdk} is not pinned in the root package.json`); \
      const overrides = Object.fromEntries( \
        Object.entries(root.overrides ?? {}).filter(([name]) => name.startsWith("@earendil-works/")), \
      ); \
      await Bun.write("package.json", JSON.stringify({ \
        name: "appstrate-mcp-runner-pi", private: true, \
        dependencies: { [sdk]: version }, overrides, \
      }, null, 2)); \
    ' && \
    bun install --production --no-progress --linker=hoisted && \
    rm /tmp/root-package.json

# ── Stage 2 — the runner ───────────────────────────────────────────
FROM ${RUNTIME_IMAGE} AS runtime

ARG BUILD_VERSION=unknown
ARG BUILD_REVISION=unknown
ARG BUILD_CREATED

LABEL org.opencontainers.image.title="Appstrate MCP Runner (Pi)" \
      org.opencontainers.image.description="Per-integration Bun runner with the Pi SDK for AFPS server.type=\"pi\" (docker mode)" \
      org.opencontainers.image.source="https://github.com/appstrate/appstrate" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.vendor="Appstrate" \
      org.opencontainers.image.version="${BUILD_VERSION}" \
      org.opencontainers.image.revision="${BUILD_REVISION}" \
      org.opencontainers.image.created="${BUILD_CREATED}"

# The agent's tools and the Python venv (`agent-tools.sh` lists them, with why each is there), for
# the runner user, pinned at UID 1001, the owner of the per-run workspace volume (see the bun
# runner). `/workspace` exists owned by the runner: the engine gives an empty volume mounted there
# the ownership of the image's directory, so a workspace this runner mounts first is the runner's.
COPY sandbox/runners/pi/agent-tools.sh /tmp/agent-tools.sh
RUN /tmp/agent-tools.sh 1001 && \
    rm /tmp/agent-tools.sh && \
    addgroup -g 1001 runner && \
    adduser -D -u 1001 -G runner -s /bin/bash runner && \
    mkdir -p /opt/pi/bundle /workspace && \
    chown runner:runner /opt/pi/bundle /workspace && \
    ln -s /opt/pi/bundle /bundle

# The venv first on `PATH`, so `python3` and `pip` resolve to it in every process the runner
# spawns; `VIRTUAL_ENV` is the signal pip, poetry and uv read to know they are inside one.
ENV VIRTUAL_ENV=/opt/agent-venv \
    PATH="/opt/agent-venv/bin:${PATH}"

COPY --from=sdk /opt/pi/node_modules /opt/pi/node_modules

USER runner:runner
WORKDIR /bundle

# The sidecar passes the entry point inside the container (e.g. `/bundle/server/index.ts`).
ENTRYPOINT ["bun", "--no-install"]
