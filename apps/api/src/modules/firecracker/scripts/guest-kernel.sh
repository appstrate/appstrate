#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Provide the guest kernel: the one a release already published when it comes from
# the current recipe (build-kernel.sh), else a build from source, minutes long.
#
#   apps/api/src/modules/firecracker/scripts/guest-kernel.sh [output-path]
#
# The checksums below are the only trust anchor: the file is refused unless it
# matches, wherever it was served from.
#
# After a change to build-kernel.sh every caller builds from source, releases
# included. Once a release has shipped the new kernel, update the four pins:
# RECIPE_SHA256 is the sha256 of build-kernel.sh, the two others are in that
# release's firecracker-artifacts-manifest.json.
set -euo pipefail

OUT="${1:-./data/firecracker/vmlinux}"
BUILD="$(dirname "$0")/build-kernel.sh"

RECIPE_SHA256="8e932f4a7c27667589e8bcbd96e956cdd24c2f3c22c92f89d8654034aaf440a2"
RELEASE="v1.0.0-beta.77"
case "$(uname -m)" in
  x86_64)  ARCH=x86_64  VMLINUX_SHA256="909550cb4ca1eec466d62285a160ce156d4bc4a28739c0988181bd4f66cd52c2" ;;
  aarch64) ARCH=aarch64 VMLINUX_SHA256="90edf9023aa0e082b563cc16528cc2a222490c5982f130446234e19ff891c5e9" ;;
  *) exec bash "$BUILD" "$OUT" ;;
esac

if [ "$(sha256sum "$BUILD" | cut -d' ' -f1)" != "$RECIPE_SHA256" ] ||
  [ -n "${KERNEL_VERSION:-}${KERNEL_COMMIT:-}${FIRECRACKER_REF:-}${CONFIG_SHA256:-}" ]; then
  echo "${GITHUB_ACTIONS:+::warning::}Guest kernel recipe differs from the one pinned in guest-kernel.sh: building from source"
  exec bash "$BUILD" "$OUT"
fi

mkdir -p "$(dirname "$OUT")"
URL="https://github.com/appstrate/appstrate/releases/download/$RELEASE/vmlinux-$ARCH"
if ! curl -fsSL --retry 3 -o "$OUT.tmp" "$URL"; then
  echo "${GITHUB_ACTIONS:+::warning::}Could not download $URL: building from source"
  rm -f "$OUT.tmp"
  exec bash "$BUILD" "$OUT"
fi
if ! echo "$VMLINUX_SHA256  $OUT.tmp" | sha256sum -c - >/dev/null; then
  rm -f "$OUT.tmp"
  echo "FATAL: $URL does not match its pinned checksum" >&2
  exit 1
fi
mv "$OUT.tmp" "$OUT"
echo "==> Done: $OUT ($RELEASE, $ARCH)"
