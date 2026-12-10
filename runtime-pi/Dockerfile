# syntax=docker/dockerfile:1.20
# Requires BuildKit (Docker 23+, or DOCKER_BUILDKIT=1) — the `COPY --parents` directives below are BuildKit-only.
#
# Appstrate Pi — AI agent runtime for ephemeral agent runs.
#
# Build from the repo root so the workspace graph (`@appstrate/*`
# workspace:* specs) resolves identically to local installs:
#
#   docker build \
#     -t appstrate-pi \
#     -f runtime-pi/Dockerfile \
#     .
#
# No `--platform` flag: build the HOST architecture. Running an amd64 image
# on an arm64 dev host (Apple Silicon) goes through Rosetta/QEMU emulation
# and multiplies container cold start ~4x (measured: runtime ready 3.8s
# emulated vs 1.2s native). CI's release pipeline builds its own multi-arch
# (amd64+arm64) images via buildx — it does not use this default.
#
# All paths below are relative to the repo root.

ARG BUN_IMAGE=oven/bun:1.4.2-alpine

# ── Stage 1 — dependency install ──────────────────────────────────
# Produces a runtime-pi-scoped `node_modules` tree (filter-installed
# from the root lockfile). Kept separate so the install layer caches
# independently of source changes.
FROM ${BUN_IMAGE} AS deps

WORKDIR /build

# Root manifest + lockfile. Every workspace member referenced by the
# lockfile must have its manifest on disk — `bun install --frozen-lockfile`
# walks the full graph even when only a subset is needed at runtime.
#
# `COPY --parents` (stable since dockerfile 1.20) preserves each match's
# directory structure, so the member manifests are derived from the monorepo
# graph instead of a hand-maintained list:
#   */package.json    → runtime-pi, e2e            (depth-1 members)
#   */*/package.json  → apps/*, packages/*, runtime-pi/sidecar  (depth-2)
# Adding a new workspace package requires ZERO edits here.
COPY package.json bun.lock ./
COPY --parents */package.json */*/package.json ./

# `--filter=appstrate-pi-runtime` restricts the install to runtime-pi's
# subgraph (the Pi SDK pair, @appstrate/afps-runtime, @appstrate/runner-pi
# + their transitive deps), excluding apps/api, apps/web, and the
# workspace dev toolchain — the runtime image ships only the runtime subgraph,
# not the full workspace tree. runtime-pi has no devDeps of its own and
# `--filter` does not pull transitive workspace pkgs' devDeps, so `--production`
# would be a no-op for what's installed here — we omit it.
RUN --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    bun install \
        --frozen-lockfile \
        --filter=appstrate-pi-runtime \
        --no-progress

# Pre-bundle the entrypoint to a single .js file. This collapses the
# 522-module ESM resolution graph (workspace symlinks + nested
# node_modules) into a single file that Bun loads in one read — shaving
# ~100-300 ms off container cold start.
#
# The Pi SDK pair (@earendil-works/pi-ai, @earendil-works/pi-coding-agent)
# is kept `--external` deliberately. The SDK is large (~10 MB
# bundled), uses dynamic provider dispatch, and we have observed
# bundling it inlines transient modules that hurt rather than help.
# Symlinks for the SDK pair remain on disk in the runtime stage so the
# `--external` import resolves at runtime via the same path the
# unbundled entrypoint used.
#
# Workspace sources for `@appstrate/*` packages are bundled INLINE into
# the output file. They exist only in this build stage — the runtime
# stage ships the bundle, never these sources.
COPY packages/afps-runtime/src    packages/afps-runtime/src
COPY packages/afps-shared/src     packages/afps-shared/src
COPY packages/core/src            packages/core/src
COPY packages/mcp-transport/src   packages/mcp-transport/src
COPY packages/runner-pi/src       packages/runner-pi/src
COPY runtime-pi/mcp/              runtime-pi/mcp/
COPY runtime-pi/*.ts              runtime-pi/

# NO minification. `--minify-whitespace` was tried here and reverted: it
# collapses the whole bundle onto a couple of lines (measured: 1023 lines ->
# 2 on a representative build), which destroys the line/column positions in
# every production stack trace. It bought only the removal of the
# `// packages/core/src/…` banner `bun build` emits above each inlined module.
# Trading readable stack traces for the concealment of path strings is a bad
# deal, and concealment was never the point of this stage — see the runtime
# COPY below and SECURITY.md: the bundle is readable platform code either way.
# `--minify` (identifier mangling) is worse still: it renames functions and
# breaks name-dependent runtime lookups (`fn.name`, class-name dispatch).
#
# `launcher.ts` is the container's first process (see ENTRYPOINT below).
RUN bun build runtime-pi/entrypoint.ts runtime-pi/launcher.ts \
        --target=bun \
        --external='@earendil-works/pi-ai' \
        --external='@earendil-works/pi-coding-agent' \
        --outdir=runtime-pi/dist

# ── Stage 2 — runtime ─────────────────────────────────────────────
FROM ${BUN_IMAGE} AS runtime

# Standard OCI image metadata. CI passes real values via --build-arg.
ARG BUILD_VERSION=unknown
ARG BUILD_REVISION=unknown
ARG BUILD_CREATED

LABEL org.opencontainers.image.title="Appstrate Pi" \
      org.opencontainers.image.description="AI agent runtime for ephemeral agent runs" \
      org.opencontainers.image.source="https://github.com/appstrate/appstrate" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.vendor="Appstrate" \
      org.opencontainers.image.version="${BUILD_VERSION}" \
      org.opencontainers.image.revision="${BUILD_REVISION}" \
      org.opencontainers.image.created="${BUILD_CREATED}"

# Pin the production environment (standard tooling hygiene).
ENV NODE_ENV=production

# Runtime-only packages:
#   - bash             Pi coding-agent's bash tool
#   - git              `git init` on workspace cold start
#   - curl             agent-side HTTP helper (referenced in platform prompt)
#   - ca-certificates  TLS trust store for outbound LLM / provider calls
#   - python3, py3-pip tool compatibility for Python-based agent tools
#   - poppler-utils    `pdftotext` & co: PDF text extraction the `pi` user
#                      cannot install at run time (no root)
#   - file, zip        file-type detection and archive creation: the two
#                      commands agents most often reach for and miss (busybox
#                      ships `unzip` but neither of these); same no-root reason
#
# Python isolation via virtualenv (/opt/agent-venv on PATH). Solves three
# overlapping problems in one move:
#   1. PEP 370 — `pip install --user X; import X` in the same process used
#      to fail because Alpine doesn't pre-create ~/.local/lib/pythonX.Y/
#      site-packages, so site.py wouldn't add it to sys.path at boot.
#   2. PEP 668 — modern Alpine flags the system Python as
#      "externally-managed", so plain `pip install` against system Python
#      is rejected without --break-system-packages.
#   3. Python version drift — pre-creating .local/lib/python3.12 hardcoded
#      a version that silently breaks if Alpine bumps Python.
# A venv sidesteps all three: it's never externally-managed, sys.path is
# rooted in the venv's own site-packages (always present), and the path
# self-aligns with whatever python3 ships in the base image.
#
# Common data libraries are baked into the venv:
#   - openpyxl   Excel read/write — concrete demand from office-automation
#                skills (edi-order-parser, orgabusiness-export-compta)
#   - pandas     tabular data wrangling (CSV/Excel pipelines)
#   - requests   de-facto HTTP client that generated Python assumes exists
#   - pypdf2     PDF read/split/merge (PyPDF2 3.0.1 is the final release —
#                superseded by pypdf, but skills and LLMs still
#                `import PyPDF2` by that name, so we ship what they import)
#   - pypdf      its maintained successor, imported under that name by
#                current code
#   - pyyaml     `import yaml` — config and front-matter parsing
#   - beautifulsoup4  `import bs4` — HTML parsing of fetched pages
# Pre-installing costs ~160 MB uncompressed (pandas + numpy dominate;
# the other six total <20 MB) but removes a cold `pip install` plus a
# ModuleNotFoundError retry loop from every run that touches spreadsheets,
# PDFs, YAML or HTML. The bar for this list: small, and missed by runs of
# several organizations. Heavier libraries (pillow, cryptography,
# pdfplumber, python-docx: 15-25 MB each) stay out — the agent installs them
# in a few seconds when a run needs one. Versions are deliberately
# unpinned: they resolve at image build time and the image is immutable
# per release tag, so runs are reproducible without a pin list to
# maintain. All of them ship pure-python or musllinux wheels — no build
# toolchain (gcc, musl-dev) is needed in the image.
#
# Create the unprivileged `pi` user in the same layer.
RUN apk add --no-cache \
        bash \
        ca-certificates \
        curl \
        file \
        git \
        poppler-utils \
        python3 \
        py3-pip \
        zip \
 && addgroup -g 1001 pi \
 && adduser  -D -u 1001 -G pi -s /bin/bash pi \
 && python3 -m venv /opt/agent-venv \
 && /opt/agent-venv/bin/pip install --no-cache-dir --upgrade pip \
 && /opt/agent-venv/bin/pip install --no-cache-dir openpyxl pandas requests pypdf2 pypdf pyyaml beautifulsoup4 \
 && chown -R pi:pi /opt/agent-venv

# Put the venv first on PATH so `python3` and `pip` resolve to the venv
# binaries from any process the agent spawns. VIRTUAL_ENV is the
# canonical signal consulted by tools (pip, poetry, uv) to confirm
# they're operating inside an active environment.
ENV VIRTUAL_ENV=/opt/agent-venv \
    PATH="/opt/agent-venv/bin:${PATH}"

WORKDIR /runtime

# Workspace node_modules. Bun stores shared deps at the root and links
# per-package trees into it — both levels are required at import time.
COPY --from=deps /build/node_modules                       ./node_modules
COPY --from=deps /build/packages/afps-runtime/node_modules  ./packages/afps-runtime/node_modules
COPY --from=deps /build/packages/core/node_modules          ./packages/core/node_modules
COPY --from=deps /build/packages/mcp-transport/node_modules ./packages/mcp-transport/node_modules
COPY --from=deps /build/packages/runner-pi/node_modules     ./packages/runner-pi/node_modules
COPY --from=deps /build/runtime-pi/node_modules             ./runtime-pi/node_modules

# No `@appstrate/*` workspace sources are copied here, and no `@appstrate`
# symlinks are restored: `bun build` inlined every workspace module into
# /runtime/dist/entrypoint.js in the deps stage, so nothing in the running
# container resolves `@appstrate/*` at all. The per-package
# `node_modules/@appstrate/*` symlinks that came across with the COPYs
# above therefore dangle, harmlessly — BuildKit preserves symlinks rather
# than dereferencing them, so their targets are simply absent from the
# image.
#
# Consequence for whoever comes next: adding a *runtime* import of a
# workspace package — a dynamic import, a subprocess running a `.ts` file,
# anything outside the static graph `bun build` can see — will fail with
# ERR_MODULE_NOT_FOUND in the image while working fine locally. Making it
# work means bringing back both the `packages/<pkg>/{src,package.json}`
# COPY and the symlink, which puts the raw platform SOURCE TREE back
# inside the sandbox (see the comment on the entrypoint COPY below).

# Pi SDK pair (@earendil-works/pi-ai, @earendil-works/pi-coding-agent) lands
# in runtime-pi/node_modules per bun's hoisting decisions. The bundle at
# /runtime/dist/ keeps the pair `--external`, and its resolution walks up
# to /runtime/node_modules, so symlink the pair there.
RUN mkdir -p node_modules/@earendil-works \
 && ln -s /runtime/runtime-pi/node_modules/@earendil-works/pi-ai           node_modules/@earendil-works/pi-ai \
 && ln -s /runtime/runtime-pi/node_modules/@earendil-works/pi-coding-agent node_modules/@earendil-works/pi-coding-agent

# The pre-bundled entrypoint, and nothing else. The `.ts` sources it was
# built from (`runtime-pi/*.ts`, `runtime-pi/mcp/`) are deliberately NOT
# copied: `bun build` inlines them, so they are dead weight at runtime.
#
# Why bother removing dead weight: the agent container has no egress
# except through the sidecar, so what it can read is what it knows. A
# confused agent that reads `/runtime` used to recover the platform's
# architecture from the source comments — the sidecar endpoints, the
# credential-injection design, the sentence "the agent connects
# unauthenticated". No secrets were exposed, and this is NOT a
# confidentiality boundary — do not let anyone promote it into one.
# What ships is still readable platform code: `bun build` drops comments
# but keeps identifiers, string literals, and a `// packages/core/src/…`
# banner above every inlined module, so the bundle names the source tree
# it came from. The repo's public SECURITY.md documents the design in
# more detail than any of it. What actually changes is that the PROSE
# rationale — the comments explaining why the design is what it is — is
# no longer sitting in the sandbox, and the sandbox has no egress to go
# read it. Defence in depth against agent confusion and low-effort
# injection; nothing more, and nothing should be built on top of it.
COPY --from=deps /build/runtime-pi/dist/entrypoint.js /build/runtime-pi/dist/launcher.js ./dist/

# Pre-warmed Bun transpiler cache. Bun re-parses every JS file
# >50 KB on each process start — for the ~1.6 MB bundled entrypoint plus the
# external Pi SDK dist files that is a large share of the per-run cold start,
# and on the firecracker adapter (VM-per-run, empty guest page cache) it is
# paid on EVERY run. Baking the cache into the image turns that parse into a
# single mmap-able `.pile` read. Priming = actually loading the module graph
# with the cache path set: the entrypoint run exits 1 on env validation
# (expected — AFTER the full static graph evaluated), then the lazily-imported
# SDKs are loaded explicitly. Entries are keyed by content hash + Bun version,
# so a stale cache is ignored, never wrong.
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=/runtime/.transpiler-cache
RUN mkdir -p /runtime/.transpiler-cache \
 && (bun /runtime/dist/entrypoint.js < /dev/null > /dev/null 2>&1 || true) \
 && bun -e 'await import("@earendil-works/pi-ai"); await import("@earendil-works/pi-coding-agent");' \
 # Fail the build if priming produced nothing — an empty cache would be a
 # silent cold-start regression (the entrypoint run above swallows its exit
 # code by design, so this is the only guard that the graph actually loaded).
 && [ -n "$(ls -A /runtime/.transpiler-cache)" ]

# Everything under /runtime (bundle, node_modules, transpiler cache) stays
# root-owned and read-only to the agent uid: it is the only code the runtime
# process loads, including lazily after boot (e.g. a Pi SDK dynamic import),
# and a cache entry is loaded in place of its source. Nothing writes there at
# run time; Bun skips writing a cache entry it cannot store.

# Agent workspace. Nothing under `/workspace` resolves against npm
# packages: `/runtime/node_modules` is not on the resolution path from
# `/workspace`, and `prepareBundleForPi` (packages/runner-pi) only stages
# skills — it does no module resolution and links no dependencies.
RUN mkdir -p /workspace && chown pi:pi /workspace

USER pi:pi

# Entrypoint failures (missing bundle, malformed env) produce an
# immediate non-zero exit after posting an `appstrate.error` event to
# the platform's HTTP sink — the container lifecycle reports health,
# no separate probe endpoint is needed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD test -f /runtime/dist/entrypoint.js || exit 1

# The launcher holds the run-scoped secrets and hands them to the entrypoint
# over stdin, so they are never in the environment of the process running the
# agent (`runtime-pi/launcher.ts`).
ENTRYPOINT ["bun", "run", "/runtime/dist/launcher.js", "/runtime/dist/entrypoint.js"]
