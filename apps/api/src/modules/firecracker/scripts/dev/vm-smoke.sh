#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Firecracker smoke suite — runs ON the Linux/KVM host (directly, or inside
# the Lima dev VM via run-in-vm.sh). Builds missing artifacts, runs the
# focused unit tests, then starts a real sandbox through the engine.
set -euo pipefail

cd "$(dirname "$0")/../../../../../../.."
export PATH="$HOME/.bun/bin:$PATH"

command -v bun >/dev/null || { echo "bun is required" >&2; exit 1; }
[ -e /dev/kvm ] || { echo "/dev/kvm missing — KVM host required" >&2; exit 1; }

echo "==> bun install"
bun install --no-progress

KERNEL="./data/firecracker/vmlinux"
ROOTFS="./data/firecracker/rootfs.ext4"

if [ ! -f "$KERNEL" ]; then
  echo "==> Providing guest kernel (built from source, minutes long, when its recipe changed)"
  bash apps/api/src/modules/firecracker/scripts/guest-kernel.sh "$KERNEL"
fi

if [ ! -f "$ROOTFS" ] || [ "${FORCE_ROOTFS:-0}" = "1" ]; then
  echo "==> Building guest rootfs (first build compiles the pi runner + sidecar images — slow)"
  bash apps/api/src/modules/firecracker/scripts/build-rootfs.sh "$ROOTFS"
fi

echo "==> Unit tests (firecracker helpers)"
TEST_TIER=0 bun test ./apps/api/src/modules/firecracker/test/unit

echo "==> End-to-end smoke (real microVM, jailed VMM)"
# Root: the engine's default FIRECRACKER_JAILER=on chroots each VMM
# and drops it to a per-VM uid — same posture as the production daemon
# (systemd User=root). sudo-rs (the default sudo since Ubuntu 25.10, hence
# on the ubuntu-latest runners) ignores `-E` with only a warning, which
# silently dropped FIRECRACKER_DATA_DIR and failed the jail socket-path guard
# (#2153): the FIRECRACKER_* vars are named in `--preserve-env=<list>`, and
# PATH (the caller's bun/jailer resolution) goes through `env` because sudo
# resets it either way.
if [ "$(id -u)" = "0" ]; then
  bun run apps/api/src/modules/firecracker/scripts/dev/smoke.ts
else
  # `|| true`: compgen exits 1 when no FIRECRACKER_* is set (pipefail + -e).
  fc_vars=$(compgen -e -X '!FIRECRACKER_*' | paste -sd, -) || true
  sudo ${fc_vars:+"--preserve-env=$fc_vars"} env "PATH=$PATH" bun run apps/api/src/modules/firecracker/scripts/dev/smoke.ts
fi

echo "ALL FIRECRACKER CHECKS PASSED"
