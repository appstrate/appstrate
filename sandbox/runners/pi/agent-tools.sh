#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
#
# The command-line tools an agent finds in its sandbox, installed into an Alpine image as root,
# for the unprivileged user whose uid is the first argument. Existing agents call these from
# `bash`, and the user cannot install a system package at run time (no root).
#
# System packages:
#   - bash             the `bash` tool's shell
#   - git              `git init` on workspace cold start, working-tree commands
#   - openssh-client   git over SSH
#   - curl             agent-side HTTP helper (referenced in the platform prompt)
#   - ca-certificates  TLS trust store for outbound calls
#   - python3, py3-pip tool compatibility for Python-based agent tools
#   - poppler-utils    `pdftotext` & co: PDF text extraction
#   - file, zip        file-type detection and archive creation: the two commands agents most
#                      often reach for and miss (busybox ships `unzip` but neither of these)
#   - ripgrep, fd      the Pi SDK's search tools call them, and the platform prompt names them
#   - grep, sed, coreutils, findutils, diffutils
#                      the GNU tools models write for, over busybox's, which refuse common options
#                      (`grep --include`, `find -printf`, `date -d '2 days ago'`): a command whose
#                      errors are discarded then looks like one that found nothing
#   - jq               JSON on the command line
#   - nodejs           the Node.js models write scripts and run package CLIs for: the base image's
#                      `node` is Bun under that name, last on `PATH`, and refuses `node -v`
#   - npm              `npm install` in the workspace, and `npx` (same package) for a CLI used once
# Node.js and npm cost about 68 MB uncompressed (Node.js and its ICU data; npm itself is under
# 7 MB). `npm install -g` fails with EACCES, the user not being root: a CLI is run with `npx`.
# npm installs into the nearest parent directory that holds a `package.json` or a `node_modules`,
# so an image must carry neither at `/`: `npm install` in a bare workspace would write there.
#
# Python isolation via a virtualenv, `/opt/agent-venv`, which the image puts first on `PATH` and
# names in `VIRTUAL_ENV` (an `ENV` line in the Dockerfile: a script cannot set the image's
# environment). It solves three overlapping problems in one move:
#   1. PEP 370: `pip install --user X; import X` in the same process fails because Alpine does not
#      pre-create ~/.local/lib/pythonX.Y/site-packages, so site.py does not add it to sys.path.
#   2. PEP 668: Alpine flags the system Python as "externally-managed", so plain `pip install`
#      against it is refused without --break-system-packages.
#   3. Python version drift: pre-creating .local/lib/python3.12 hardcodes a version that breaks
#      silently when Alpine bumps Python.
# A venv is never externally-managed, its sys.path is rooted in its own site-packages (always
# present), and its path follows whatever python3 the base image ships. It belongs to the user, so
# `pip install` works without root.
# The Firecracker guest runs a runner on a pool uid and loses the image's `ENV`: its rootfs chains
# a venv per runner uid onto this one (`apps/api/src/modules/firecracker/scripts/Dockerfile.rootfs`).
#
# Common data libraries are baked into the venv:
#   - openpyxl   Excel read/write: concrete demand from office-automation skills
#   - pandas     tabular data wrangling (CSV/Excel pipelines)
#   - requests   the HTTP client generated Python assumes exists
#   - pypdf2     PDF read/split/merge (PyPDF2 3.0.1 is the final release, superseded by pypdf,
#                but skills and models still `import PyPDF2` by that name)
#   - pypdf      its maintained successor, imported under that name by current code
#   - pyyaml     `import yaml`: config and front-matter parsing
#   - beautifulsoup4  `import bs4`: HTML parsing of fetched pages
# They cost about 160 MB uncompressed (pandas and numpy dominate; the other six total under
# 20 MB) and remove a cold `pip install` plus a ModuleNotFoundError retry loop from every run that
# touches spreadsheets, PDFs, YAML or HTML. The bar for this list: small, and missed by runs of
# several organizations. Heavier libraries (pillow, cryptography, pdfplumber, python-docx: 15 to
# 25 MB each) stay out: the agent installs them in a few seconds when a run needs one. Versions
# are unpinned: they resolve at image build time and the image is immutable per release tag. All
# of them ship pure-python or musllinux wheels, so no build toolchain is needed in the image.

set -eu

uid="$1"

apk add --no-cache \
    bash \
    ca-certificates \
    coreutils \
    curl \
    diffutils \
    fd \
    file \
    findutils \
    git \
    grep \
    jq \
    nodejs \
    npm \
    openssh-client \
    poppler-utils \
    py3-pip \
    python3 \
    ripgrep \
    sed \
    zip

python3 -m venv /opt/agent-venv
/opt/agent-venv/bin/pip install --no-cache-dir --upgrade pip
/opt/agent-venv/bin/pip install --no-cache-dir \
    openpyxl pandas requests pypdf2 pypdf pyyaml beautifulsoup4
chown -R "$uid:$uid" /opt/agent-venv
