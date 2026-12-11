// SPDX-License-Identifier: Apache-2.0

/**
 * Pure builders for the per-run Firecracker machine configuration, the
 * guest kernel command line, and the guest supervisor config. No I/O —
 * everything here is unit-testable without KVM.
 *
 * Wire shapes:
 *   - The Firecracker `--config-file` JSON follows the Firecracker API
 *     schema (their casing, e.g. `kernel_image_path`).
 *   - The guest config (`config.json` on the config drive) is an
 *     Appstrate wire format → snake_case, consumed by
 *     `apps/api/src/modules/firecracker/guest/supervisor.ts` inside the microVM.
 */

import { SUBNET_NETMASK, type RunSubnet } from "./subnet.ts";
// The config-drive wire contract is shared with its in-guest consumer —
// single definition next to the supervisor, imported type-only.
import type { GuestConfig } from "./guest/guest-config.ts";
// Same address the guest firewall drops once the credentials are fetched.
import { MMDS_IPV4_ADDRESS } from "./guest/firewall.ts";

interface BuildGuestConfigInput {
  sandboxId: string;
  platformIp: string;
  platformPort: number;
  /** The host end of the sandbox's /30 — the one address the guest admits on its control port. */
  hostIp: string;
  sidecarEnv: Record<string, string>;
  /**
   * Where the guest's secrets come from — `"mmds"` (broker; the drive env
   * map is stripped of secret keys) or `"inline"` (drive carries them).
   * See {@link GuestConfig.credentials}.
   */
  credentialSource: "mmds" | "inline";
}

export function buildGuestConfig(input: BuildGuestConfigInput): GuestConfig {
  return {
    sandbox_id: input.sandboxId,
    credentials: { source: input.credentialSource },
    network: {
      platform_ip: input.platformIp,
      platform_port: input.platformPort,
      host_ip: input.hostIp,
    },
    sidecar: { env: input.sidecarEnv },
  };
}

/**
 * Kernel command line. `ip=` wires eth0 statically before userspace runs
 * (no DHCP in the guest); `init=` hands PID 1 to the Appstrate guest init,
 * which sets up the tmpfs overlay and executes the supervisor.
 * `reboot=k panic=1` make any guest reboot/panic terminate the VMM
 * process — the engine observes that as the sandbox's end.
 */
export function buildKernelBootArgs(subnet: RunSubnet): string {
  return [
    "console=ttyS0",
    // Boot-latency trim: every kernel printk over the emulated 16550 UART
    // is a per-character VM exit. `quiet loglevel=1` silences boot chatter
    // (userspace writes — init/supervisor/sidecar logs — are
    // unaffected); the i8042.* stubs skip PS/2 controller probing on
    // hardware Firecracker doesn't emulate; random.trust_cpu seeds the
    // CRNG from RDRAND so early boot never blocks on the entropy pool.
    "quiet",
    "loglevel=1",
    "i8042.noaux",
    "i8042.nomux",
    "i8042.nopnp",
    "i8042.dumbkbd",
    "random.trust_cpu=on",
    "reboot=k",
    "panic=1",
    "pci=off",
    // No IPv6 in the guest: the in-guest uid rules filter IPv4 addresses
    // only. The host side holds without it too — every TAP has IPv6 off and
    // the host's ip6 table drops IPv6 on every TAP (host-net.ts).
    "ipv6.disable=1",
    `ip=${subnet.guestIp}::${subnet.hostIp}:${SUBNET_NETMASK}::eth0:off`,
    "init=/sbin/appstrate-init",
  ].join(" ");
}

interface BuildVmConfigInput {
  /**
   * Path mapping is the CALLER's contract: host-absolute paths for a
   * direct (unjailed) spawn, chroot-relative paths (`/vmlinux`, …) for a
   * jailed spawn — firecracker resolves them after pivot_root. This
   * builder never resolves or rewrites them.
   */
  kernelPath: string;
  rootfsPath: string;
  configDrivePath: string;
  bootArgs: string;
  subnet: RunSubnet;
  vcpuCount: number;
  memSizeMib: number;
  /**
   * Add the MMDS config block (credential broker). When true the VMM
   * intercepts {@link MMDS_IPV4_ADDRESS} on `eth0` and serves the in-memory
   * data store the daemon PUTs post-boot — the guest supervisor fetches the
   * run's secrets from it (FIRECRACKER_CREDENTIAL_BROKER=mmds). Omitted for
   * the config-drive broker.
   */
  mmds?: boolean;
}

/** The guest NIC MMDS is bound to — wired into the `network-interfaces` iface_id below. */
const MMDS_NETWORK_INTERFACE = "eth0";

/**
 * Per-device token-bucket rate limiters (Firecracker's dual-bucket
 * design: bytes + ops, each refilled per `refill_time` ms). These are
 * DoS bounds against a hostile guest flooding host I/O — not workload
 * QoS — so they are deliberately generous and not operator-tunable:
 *
 *   - drives: a large one-time burst lets the boot read the rootfs at
 *     full speed; the sustained rate only throttles a guest that keeps
 *     hammering the (read-only) block devices afterwards.
 *   - network: ~25 MiB/s sustained per direction with a burst allowance
 *     for legitimate downloads (package installs, artifact pulls).
 */
const DRIVE_RATE_LIMITER = {
  bandwidth: { size: 50 * 1024 * 1024, refill_time: 1000, one_time_burst: 1024 * 1024 * 1024 },
  ops: { size: 20_000, refill_time: 1000, one_time_burst: 100_000 },
};
const NET_RATE_LIMITER = {
  bandwidth: { size: 25 * 1024 * 1024, refill_time: 1000, one_time_burst: 200 * 1024 * 1024 },
  ops: { size: 50_000, refill_time: 1000, one_time_burst: 100_000 },
};

/** Firecracker `--config-file` payload (Firecracker API casing). */
export function buildVmConfig(input: BuildVmConfigInput): Record<string, unknown> {
  return {
    "boot-source": {
      kernel_image_path: input.kernelPath,
      boot_args: input.bootArgs,
    },
    drives: [
      {
        drive_id: "rootfs",
        path_on_host: input.rootfsPath,
        is_root_device: true,
        // The rootfs file is SHARED by every concurrent run — it must be
        // attached read-only; the guest init overlays a tmpfs on top for
        // per-run writes.
        is_read_only: true,
        rate_limiter: DRIVE_RATE_LIMITER,
      },
      {
        drive_id: "config",
        path_on_host: input.configDrivePath,
        is_root_device: false,
        is_read_only: true,
        rate_limiter: DRIVE_RATE_LIMITER,
      },
    ],
    "network-interfaces": [
      {
        iface_id: MMDS_NETWORK_INTERFACE,
        guest_mac: input.subnet.guestMac,
        host_dev_name: input.subnet.tapDevice,
        rx_rate_limiter: NET_RATE_LIMITER,
        tx_rate_limiter: NET_RATE_LIMITER,
      },
    ],
    "machine-config": {
      vcpu_count: input.vcpuCount,
      mem_size_mib: input.memSizeMib,
    },
    // Credential broker: V2 (session-token) MMDS on eth0. The daemon PUTs
    // the run's secrets to the in-memory store after boot; the guest
    // supervisor fetches them and then the guest firewall drops all further
    // access to MMDS_IPV4_ADDRESS. Absent for the config-drive broker.
    ...(input.mmds
      ? {
          "mmds-config": {
            version: "V2",
            network_interfaces: [MMDS_NETWORK_INTERFACE],
            ipv4_address: MMDS_IPV4_ADDRESS,
          },
        }
      : {}),
  };
}

/** Guest memory for the sidecar and the runners of a sandbox started without a run size. */
const UNSIZED_RUNNERS_MIB = 512;

/**
 * VM sizing from the run size. The microVM hosts the sized runner AND the
 * sidecar with its other runners (+ kernel/init overhead), so the guest
 * budget is the run size plus a fixed envelope. A sandbox without a run
 * size (a connect run, a run whose runners ask for none) gets the envelope
 * and a fixed runner budget.
 */
export function vmSizing(resources: { memoryBytes: number; nanoCpus: number } | null): {
  vcpuCount: number;
  memSizeMib: number;
} {
  const sidecarMib = 256;
  const systemMib = 256; // kernel + init + tmpfs overlay headroom
  if (resources === null) {
    return { vcpuCount: 2, memSizeMib: UNSIZED_RUNNERS_MIB + sidecarMib + systemMib };
  }
  const runnerMib = Math.ceil(resources.memoryBytes / (1024 * 1024));
  const vcpuFromSpec = Math.ceil(resources.nanoCpus / 1_000_000_000);
  return {
    // The sidecar and the sized runner cold-start concurrently — on a
    // single vCPU they starve each other. Budget one extra vCPU for the
    // sidecar and never go below two.
    vcpuCount: Math.min(8, Math.max(2, vcpuFromSpec + 1)),
    memSizeMib: runnerMib + sidecarMib + systemMib,
  };
}
