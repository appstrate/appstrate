#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
#
# Appstrate Firecracker guest PID 1.
#
# The rootfs block device is attached READ-ONLY (it is shared by every
# concurrent sandbox), so the first job is a tmpfs-backed overlayfs over `/` —
# the canonical Firecracker pattern. After the pivot the guest sees a
# writable root whose writes land in RAM and die with the VM. Then mount
# the pseudo-filesystems + the config drive and hand off to the bun
# supervisor, which parses the launch spec and runs the sidecar.
#
# This script never returns control to the kernel: every path ends in
# vm_exit (reboot=k on the cmdline turns that into VMM exit, which the
# host observes as the sandbox's end). stdout is the serial console.
set -u

# Firecracker exit is arch-specific: aarch64 PSCI powers off the VMM on
# `poweroff`, but x86 has no ACPI S5 emulation — `poweroff` merely halts
# the vCPU and the VMM lingers. A guest reboot (unimplemented by
# Firecracker) terminates the VMM on x86 instead.
vm_exit() {
  if [ "$(uname -m)" = "x86_64" ]; then reboot -f; else poweroff -f; fi
}

# PID 1 inherits the kernel's bare env — without sbin on PATH the
# supervisor can't find nft/setpriv, and the sidecar and runners expect bun.
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

log() { echo "[appstrate-init] $*"; }

# --- Writable overlay over the read-only rootfs ----------------------------
# /overlay, /rom are baked into the rootfs image (see Dockerfile.rootfs).
# size=50% makes the kernel's silent 50%-of-RAM tmpfs default explicit: it
# caps the guest's writable space and is accounted in host capacity planning.
# No noexec — this tmpfs backs the writable root (incl. /workspace), and
# runners legitimately execute from it.
mount -t tmpfs -o nosuid,nodev,size=50% tmpfs /overlay \
  && mkdir -p /overlay/upper /overlay/work \
  && mount -t overlay overlay \
       -o lowerdir=/,upperdir=/overlay/upper,workdir=/overlay/work /mnt \
  && pivot_root /mnt /mnt/rom
if [ $? -ne 0 ]; then
  log "FATAL: overlay/pivot_root failed"
  vm_exit
fi

# --- Pseudo-filesystems (new root) -----------------------------------------
# hidepid=2: a runner uid must not enumerate (or read the environ of)
# another uid's processes — the sidecar env holds the sandbox's credentials.
mount -t proc     -o hidepid=2 proc /proc
mount -t sysfs    sysfs    /sys     2>/dev/null || true
mount -t devtmpfs devtmpfs /dev     2>/dev/null || true
mkdir -p /dev/pts /dev/shm
mount -t devpts   devpts   /dev/pts 2>/dev/null || true
mount -t tmpfs -o nosuid,nodev tmpfs /dev/shm 2>/dev/null || true
# devtmpfs holds the kernel's device nodes only; these links are userspace's to
# create. bash opens `<(...)` and `>(...)` by a /dev/fd path. /proc/self is the
# opening process itself, whose own entry hidepid=2 never hides, so they serve
# every uid and show none of another's descriptors. Without them the shell is
# degraded and nothing less isolated: a failure is logged, the boot goes on.
for link in fd=fd stdin=fd/0 stdout=fd/1 stderr=fd/2; do
  [ -e "/dev/${link%%=*}" ] || ln -s "/proc/self/${link#*=}" "/dev/${link%%=*}" \
    || log "could not create /dev/${link%%=*}"
done

# --- Kernel hardening for a shared /tmp --------------------------------------
# Runners run model-chosen commands on uids of one shared namespace: no uid
# may plant a symlink, hardlink, FIFO or regular file in a world-writable
# sticky directory (/tmp) that another uid then follows or opens.
for setting in protected_symlinks=1 protected_hardlinks=1 protected_regular=2 protected_fifos=2; do
  if ! echo "${setting#*=}" > "/proc/sys/fs/${setting%%=*}"; then
    log "FATAL: could not set fs.${setting}"
    vm_exit
  fi
done

# --- No SYN cookies -----------------------------------------------------------
# A SYN cookie's SYN-ACK leaves with no socket attached, so no uid the
# guest firewall could check: a runner that floods a sibling's loopback
# listener would get a cookie SYN-ACK nothing attributes. Without cookies a
# full listener drops the SYN instead.
if ! echo 0 > /proc/sys/net/ipv4/tcp_syncookies; then
  log "FATAL: could not set net.ipv4.tcp_syncookies=0"
  vm_exit
fi

# --- Base runtime environment ----------------------------------------------
# eth0 is configured by the kernel `ip=` boot arg; only loopback is manual.
ip link set lo up 2>/dev/null || true
printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' > /etc/resolv.conf
chmod 1777 /tmp
mkdir -p /workspace
# Sandbox workspace: group `workspace` (1003), held by the sidecar (its
# workspace gateway) and by an integration runner only when the runner-exec
# wrapper grants it (the integration opted into /workspace). No "other"
# bits: a runner without the group cannot even list it. setgid keeps files
# created by either side group-shared.
chown 0:1003 /workspace
chmod 2770 /workspace

# --- Config drive (second virtio-block device, read-only ext4) --------------
mkdir -p /config
if ! mount -t ext4 -o ro /dev/vdb /config; then
  log "FATAL: could not mount config drive (/dev/vdb)"
  vm_exit
fi

log "handing off to supervisor"
/usr/local/bin/bun run /runtime/guest/supervisor.js
code=$?

# The supervisor normally powers off itself. Reaching here means it crashed
# before doing so — log and halt.
log "FATAL: supervisor exited ($code) without powering off"
vm_exit
