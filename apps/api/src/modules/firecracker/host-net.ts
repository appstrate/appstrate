// SPDX-License-Identifier: Apache-2.0

/**
 * Host-side network plumbing for the Firecracker orchestrator: per-run
 * TAP devices, the platform loopback alias, and the nftables policy
 * table. All mutations shell out to `ip`/`nft`/`sysctl` through an
 * injectable executor so the command surface is unit-testable without
 * CAP_NET_ADMIN.
 *
 * Host firewall policy (tables `ip appstrate_fc` and `ip6 appstrate_fc`):
 *   - guests may reach the platform API at exactly one ip:port — the
 *     loopback alias, or the remote platform endpoint when there is one
 *   - any other guest→host-local traffic is dropped (a guest must never
 *     see host-local services like Redis or the Docker socket proxy)
 *   - guest egress to the deny CIDRs (cloud metadata, RFC1918) is dropped
 *     before the general forward accept — egress means INTERNET, never the
 *     host's private neighbourhood (FIRECRACKER_EGRESS_DENY_CIDRS)
 *   - guest→internet is forwarded + masqueraded (the in-guest uid rules
 *     restrict WHICH process gets to use that egress)
 *   - guest→guest is dropped (per-run isolation)
 *   - no IPv6 crosses a TAP, in any direction: each TAP comes up with
 *     IPv6 disabled (no link-local address), and the ip6 table drops
 *     whatever IPv6 still names an `afc*` device. On a host whose kernel
 *     has no IPv6 stack at all ({@link hostHasIpv6Stack}) there is nothing
 *     to filter: neither the per-TAP setting nor the ip6 table exists there
 *   - ALL host-output IP traffic (v4 and v6) originated by a jailed VMM
 *     uid is dropped (`vmmUidRange`): the TAP rules above only see
 *     traffic coming FROM the guest — a VMM process that escaped KVM runs
 *     in the host netns, where the default firecracker seccomp still
 *     permits socket/connect, and could otherwise reach 127.0.0.1 (Redis,
 *     Postgres, the platform API), 169.254.169.254 (cloud IMDS → host IAM
 *     credentials) or the internet. A VMM opens no IP socket: its API
 *     socket is unix, it has no vsock, logger or metrics configured, MMDS
 *     is served inside the VMM, and the frames it writes to its TAP enter
 *     the host as input on that device, never through the output hook. A
 *     full per-VM netns is the deferred stronger fix.
 */

import { getErrorMessage } from "@appstrate/core/errors";
import { GUEST_CONTROL_PORT } from "./guest/firewall.ts";
import { logger } from "./runner/logger.ts";
import type { RunSubnet } from "./subnet.ts";
import { TAP_DEVICE_PREFIX } from "./subnet.ts";
import { spawnCollect } from "../../services/orchestrator/subprocess-util.ts";

export interface HostExec {
  /** Run a host command; throws with stderr context on non-zero exit. */
  run(cmd: string[], opts?: { stdin?: string }): Promise<string>;
}

/**
 * Privileged host ops (`ip`/`nft`/`mkfs.ext4`/`debugfs`) are all
 * sub-second; a command that has not returned in 30 s is wedged (e.g. a
 * kernel `unregister_netdevice` hang under `ip link del`) — kill it and
 * surface a loud error instead of hanging destroyVm/shutdown forever.
 */
const HOST_EXEC_TIMEOUT_MS = 30_000;

/** Production executor — Bun.spawn, `sudo -n` prefixed when not root. */
export function createHostExec(): HostExec {
  return {
    async run(cmd: string[], opts?: { stdin?: string }): Promise<string> {
      const argv = process.getuid?.() === 0 ? cmd : ["sudo", "-n", ...cmd];
      // The error reports the unprefixed command — the sudo wrapper is an
      // executor detail, not part of what the caller asked to run.
      const { exitCode, stdout, stderr } = await spawnCollect(argv, {
        stdin: opts?.stdin,
        timeoutMs: HOST_EXEC_TIMEOUT_MS,
      });
      if (exitCode !== 0) {
        throw new Error(`Host command failed (${exitCode}): ${cmd.join(" ")} — ${stderr.trim()}`);
      }
      return stdout;
    },
  };
}

/**
 * Complete nftables policy, applied atomically via `nft -f -`. The
 * leading `add table` + `delete table` pair makes re-application
 * idempotent (fresh boot, crash recovery, config change) without
 * touching other tables. NOT `destroy table`: that verb needs
 * nftables >= 1.0.8 AND host kernel >= 6.3, which rules out Debian 12
 * and Ubuntu 22.04 — `add` (no-op when present) followed by `delete`
 * is the portable spelling of the same idempotency.
 */
export function buildNftScript(params: {
  subnetCidr: string;
  /** The one host endpoint guests reach: see {@link GuestPlatformEndpoint}. */
  platform: GuestPlatformEndpoint;
  /** Forward-path destinations guests may never reach (metadata, RFC1918). */
  egressDenyCidrs: string[];
  /**
   * Per-VM jail uid interval (FIRECRACKER_JAILER=on). When present, the
   * `output`-hook chains also drop ALL HOST-ORIGINATED IP traffic whose
   * socket uid falls in the range — the escaped-VMM guard described in
   * the module doc. Absent with the jailer off (the VMM then runs as the
   * daemon's own uid, which a uid match could never single out).
   */
  vmmUidRange?: { base: number; hi: number };
  /**
   * The uid the daemon runs as: the only host uid whose connections may
   * reach a guest's control port. The guest admits that port from the
   * TAP's host address, which every host process shares, so the uid is
   * what singles the daemon out.
   */
  daemonUid: number;
  /**
   * Whether the host kernel has an IPv6 stack ({@link hostHasIpv6Stack}).
   * Without one the `ip6` table is not emitted: no IPv6 packet exists to
   * drop, and a kernel without the family may refuse the table.
   */
  ipv6: boolean;
}): string {
  const { subnetCidr, platform, egressDenyCidrs, vmmUidRange, daemonUid, ipv6 } = params;
  const tap = `"${TAP_DEVICE_PREFIX}*"`;
  const denySet = egressDenyCidrs.join(", ");
  const platformInputAccept = `    iifname ${tap} ip daddr ${platform.ip} tcp dport ${platform.port} accept`;
  // A remote platform: whether guest→platform traffic is delivered locally
  // (INPUT hook — the host owns the platform IP, e.g. a docker bridge
  // address) or routed (FORWARD hook) depends on host topology we don't
  // control, so the accept is emitted in BOTH chains, each before the
  // drops of its chain (a drop in ANY hooked table is final, so the accept
  // must win INSIDE this table); the unmatched copy is a no-op.
  // The forward copy matches the conntrack ORIGINAL tuple, not the packet
  // header: when the platform endpoint is a docker-published port on this
  // host, docker's DNAT (prerouting, dstnat priority) rewrites the
  // destination to the container ip:port BEFORE the forward hook runs, so a
  // plain `ip daddr` match never fires and the RFC1918 deny below kills the
  // sidecar's platform calls. `ct original` sees the pre-DNAT destination in both the
  // DNAT and the plain-routed case. The loopback alias is local delivery
  // only, so it has the input copy alone.
  const platformForwardAccept =
    platform.kind === "forward"
      ? [
          `    iifname ${tap} ct original ip daddr ${platform.ip} ct original proto-dst ${platform.port} accept`,
        ]
      : [];
  // Escaped-VMM output guard (SEC-1): a jailed VMM uid sends no IP packet
  // at all (module doc), so every one it originates is dropped, in both
  // families. The range is only given with the jailer on, which refuses to
  // boot unless the daemon is root (uid 0); the range starts at
  // FIRECRACKER_JAIL_UID_BASE, whose schema floor is 1000, so it never
  // holds the daemon's uid nor root's.
  const vmmOutputGuard = vmmUidRange
    ? [`    meta skuid ${vmmUidRange.base}-${vmmUidRange.hi} drop`]
    : [];
  return [
    `add table ip appstrate_fc`,
    `delete table ip appstrate_fc`,
    ...(ipv6 ? [`add table ip6 appstrate_fc`, `delete table ip6 appstrate_fc`] : []),
    `table ip appstrate_fc {`,
    `  chain input {`,
    `    type filter hook input priority filter; policy accept;`,
    platformInputAccept,
    // The replies of the daemon's own connections to a guest's control
    // port (the control relay): the one connection the host opens into a
    // guest. Established only — a guest cannot open one this way.
    `    iifname ${tap} tcp sport ${GUEST_CONTROL_PORT} ct state established accept`,
    `    iifname ${tap} drop`,
    `  }`,
    `  chain forward {`,
    `    type filter hook forward priority filter; policy accept;`,
    `    iifname ${tap} oifname ${tap} drop`,
    ...platformForwardAccept,
    // The platform alias rides the input hook (it lives on lo), so this
    // deny never blocks the sidecar's platform calls — only routed egress. The remote
    // platform accept above beats it by rule order.
    ...(denySet.length > 0 ? [`    iifname ${tap} ip daddr { ${denySet} } drop`] : []),
    `    iifname ${tap} accept`,
    `    oifname ${tap} ct state established,related accept`,
    `    oifname ${tap} drop`,
    `  }`,
    `  chain output {`,
    `    type filter hook output priority filter; policy accept;`,
    // Host-originated connections to a guest's control port: the daemon's
    // uid only. Another host process sharing that uid passes too; it still
    // needs the sandbox's sidecar token for anything past /health.
    `    oifname ${tap} tcp dport ${GUEST_CONTROL_PORT} meta skuid != ${daemonUid} drop`,
    ...vmmOutputGuard,
    `  }`,
    `  chain postrouting {`,
    `    type nat hook postrouting priority srcnat; policy accept;`,
    `    ip saddr ${subnetCidr} oifname != ${tap} masquerade`,
    `  }`,
    `}`,
    // IPv6: none crosses a TAP. The TAPs come up with IPv6 disabled
    // (createTap); this table drops what a TAP would still carry if that
    // setting were lost, in every direction.
    ...(ipv6
      ? [
          `table ip6 appstrate_fc {`,
          `  chain input {`,
          `    type filter hook input priority filter; policy accept;`,
          `    iifname ${tap} drop`,
          `  }`,
          `  chain forward {`,
          `    type filter hook forward priority filter; policy accept;`,
          `    iifname ${tap} drop`,
          `    oifname ${tap} drop`,
          `  }`,
          `  chain output {`,
          `    type filter hook output priority filter; policy accept;`,
          `    oifname ${tap} drop`,
          ...vmmOutputGuard,
          `  }`,
          `}`,
        ]
      : []),
    ``,
  ].join("\n");
}

/**
 * The two observations {@link hostHasIpv6Stack} combines; injectable so
 * both outcomes are unit-testable on any host.
 */
interface Ipv6StackProbe {
  /** The kernel's IPv6 sysctl tree exists (`/proc/sys/net/ipv6`). */
  sysctlTreePresent(): Promise<boolean>;
  /** An AF_INET6 socket can be opened and bound to the wildcard `::`. */
  bindsIpv6Socket(): Promise<boolean>;
}

const KERNEL_IPV6_PROBE: Ipv6StackProbe = {
  sysctlTreePresent: () => Bun.file("/proc/sys/net/ipv6/conf/all/disable_ipv6").exists(),
  async bindsIpv6Socket() {
    try {
      const socket = await Bun.udpSocket({ hostname: "::", port: 0 });
      socket.close();
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * Whether the host kernel has an IPv6 stack, i.e. whether IPv6 needs
 * filtering at all. "No stack" requires BOTH observations to fail:
 *   - `ipv6.disable=1` on the kernel command line: the module initialises
 *     inert — no `/proc/sys/net/ipv6`, and `socket(AF_INET6)` fails with
 *     EAFNOSUPPORT. No stack.
 *   - IPv6 built as a module that modprobe refuses to load (blacklisted)
 *     or a kernel built without it: same two observations. No stack. A
 *     module that is merely not loaded yet is loaded by the socket attempt
 *     (`net-pf-10` autoload), which then binds: a stack.
 *   - `net.ipv6.conf.*.disable_ipv6=1` (sysctl): the stack is present and
 *     only switched off per device, the tree exists and the wildcard bind
 *     succeeds. A stack — filtered like any other, since the setting can
 *     be flipped back at any time.
 * A host with a stack cannot read as one without: the sysctl tree exists
 * whenever the stack initialised, so a refused socket alone (seccomp, an
 * LSM rule) never decides it.
 */
export async function hostHasIpv6Stack(
  probe: Ipv6StackProbe = KERNEL_IPV6_PROBE,
): Promise<boolean> {
  if (await probe.sysctlTreePresent()) return true;
  return probe.bindsIpv6Socket();
}

/**
 * The one host endpoint guests reach. `lo_alias`: the platform is served
 * on an address bound to the host's loopback for the purpose (the dev
 * smoke harness). `forward`: the platform is elsewhere (the daemon
 * topology, e.g. a Docker container next to the appstrate-runner daemon);
 * it typically sits inside the deny CIDRs (RFC1918 / docker bridge) and
 * the run's TAP may not even have egress, so its accept beats every drop.
 * Exactly one of the two is open: the alias is neither bound nor accepted
 * when the platform is remote.
 */
export type GuestPlatformEndpoint =
  { kind: "lo_alias"; ip: string; port: number } | { kind: "forward"; ip: string; port: number };

/** One-shot host prerequisites: the loopback alias if used, IPv4 forwarding, firewall tables. */
export async function setupHostNetwork(
  exec: HostExec,
  params: Parameters<typeof buildNftScript>[0],
): Promise<void> {
  if (params.platform.kind === "lo_alias") {
    // `replace` (not `add`) → idempotent across restarts.
    await exec.run(["ip", "addr", "replace", `${params.platform.ip}/32`, "dev", "lo"]);
  }
  await exec.run(["sysctl", "-qw", "net.ipv4.ip_forward=1"]);
  await exec.run(["nft", "-f", "-"], { stdin: buildNftScript(params) });
  await allowForwardInIptables(exec);
}

/**
 * Coexist with an iptables-managed FORWARD pipeline (Docker sets the
 * policy to DROP on any host running dockerd). nftables verdicts are
 * per-table: the `accept` in `appstrate_fc` does NOT exempt guest
 * egress from a drop in the iptables-owned `ip filter` table, so the
 * TAP traffic must be whitelisted there too. Guest↔guest isolation is
 * unaffected — `appstrate_fc` still drops it regardless of these
 * accepts (a drop in ANY hooked table is final).
 *
 * Best-effort by design: a host without the iptables binary has no
 * conflicting pipeline to coexist with, and `-C` probing keeps the
 * inserts idempotent across restarts.
 */
const IPTABLES_FORWARD_RULES: string[][] = [
  ["-i", `${TAP_DEVICE_PREFIX}+`, "-j", "ACCEPT"],
  [
    "-o",
    `${TAP_DEVICE_PREFIX}+`,
    "-m",
    "conntrack",
    "--ctstate",
    "ESTABLISHED,RELATED",
    "-j",
    "ACCEPT",
  ],
];

/**
 * Idempotent iptables FORWARD mutation gated on a `-C` existence probe.
 * The acting branch differs by action so the rule set converges either
 * way: an insert (`-I`) runs only when the probe MISSES (rule absent), a
 * delete (`-D`) only when the probe HITS (rule present). The apply
 * command's own failure is handed to `onApplyError` (default: swallow) —
 * teardown ignores it, setup warns loudly.
 */
async function probeThenApply(
  exec: HostExec,
  rule: string[],
  action: "-I" | "-D",
  onApplyError: (err: unknown) => void = () => {},
): Promise<void> {
  let present: boolean;
  try {
    await exec.run(["iptables", "-C", "FORWARD", ...rule]);
    present = true;
  } catch {
    present = false;
  }
  if (action === "-I" ? present : !present) return; // Already converged.
  await exec.run(["iptables", action, "FORWARD", ...rule]).catch(onApplyError);
}

async function allowForwardInIptables(exec: HostExec): Promise<void> {
  for (const rule of IPTABLES_FORWARD_RULES) {
    // Still best-effort, but never silent: on a dockerd host (FORWARD
    // policy DROP — the exact pipeline this function coexists with) a
    // failed insert means guest egress is fully broken, and the only
    // symptom would be opaque in-run network timeouts. Production runs
    // the daemon as root (systemd unit) so this only fails on odd
    // hosts; in unprivileged dev the `sudo -n` fallback needs a
    // sudoers grant covering iptables too, not just ip/nft/sysctl
    // (see FIRECRACKER.md "Requirements & privileges").
    await probeThenApply(exec, rule, "-I", (err) => {
      logger.warn(
        "Could not insert the iptables FORWARD accept for TAP traffic — " +
          "guest egress will be blocked on hosts where iptables owns FORWARD (e.g. dockerd)",
        { rule: rule.join(" "), error: getErrorMessage(err) },
      );
    });
  }
}

/**
 * Remove the policy tables and the iptables FORWARD accepts. The lo alias
 * and the sysctls are left in place — both are idempotent (`replace`/set)
 * and harmless without TAP devices. Best-effort: teardown runs on shutdown
 * paths where the rules may already be gone.
 */
export async function teardownHostNetwork(exec: HostExec): Promise<void> {
  // `delete` (not `destroy`, nftables >= 1.0.8 only) — absent-table
  // errors (the ip6 table on a host without IPv6 included) are swallowed
  // like every other teardown step here.
  await exec.run(["nft", "delete", "table", "ip", "appstrate_fc"]).catch(() => {});
  await exec.run(["nft", "delete", "table", "ip6", "appstrate_fc"]).catch(() => {});
  for (const rule of IPTABLES_FORWARD_RULES) {
    await probeThenApply(exec, rule, "-D");
  }
}

/**
 * Create + bring up one run's TAP device. `ip -batch -` executes the
 * add/addr sequence from stdin and aborts at the first failing line (no
 * `-force`); the device comes up last, once every setting below holds.
 *
 * IPv6 is disabled on the device BEFORE it comes up, so it never gets a
 * link-local address: no IPv6 path exists between a guest and the host.
 * On a host without an IPv6 stack the setting does not exist and there is
 * no IPv6 to disable; with one, a refused setting fails the TAP.
 *
 * Strict reverse-path filtering on the TAP is the L3 anti-spoofing layer:
 * the kernel drops any guest packet whose source address does not route
 * back through this TAP, so a guest cannot emit traffic with another
 * guest's (or any foreign) source IP. Legitimate traffic always passes —
 * the guest's only valid source is its /30 address, which is directly
 * connected on this interface (this includes replies to the platform's
 * loopback alias). Effective rp_filter is max(conf.all, conf.<iface>) — a
 * loose host default (conf.all.rp_filter=2) would OVERRIDE the per-interface
 * strict value, so we pin BOTH `conf.all` and `conf.<iface>` to strict (1)
 * when bringing the TAP up (see createTap).
 */
export async function createTap(
  exec: HostExec,
  subnet: RunSubnet,
  opts: {
    /**
     * Jailer mode: create the TAP owned by the run's jail uid.
     * TUNSETIFF on an existing device needs CAP_NET_ADMIN unless the
     * caller matches the device owner — the jailed VMM (unprivileged
     * per-VM uid, no capabilities) can only attach to a TAP born as its
     * own. Absent (jailer off) the device stays root-owned as before.
     */
    ownerUid?: number;
    /** Whether the host kernel has an IPv6 stack ({@link hostHasIpv6Stack}). */
    ipv6: boolean;
  },
): Promise<void> {
  const owner = opts.ownerUid !== undefined ? ` user ${opts.ownerUid}` : "";
  const batch =
    [
      `tuntap add dev ${subnet.tapDevice} mode tap${owner}`,
      `addr add ${subnet.hostIp}/30 dev ${subnet.tapDevice}`,
    ].join("\n") + "\n";
  try {
    await exec.run(["ip", "-batch", "-"], { stdin: batch });
    if (opts.ipv6) {
      await exec.run(["sysctl", "-qw", `net.ipv6.conf.${subnet.tapDevice}.disable_ipv6=1`]);
    }
    // The kernel uses max(conf.all.rp_filter, conf.<iface>.rp_filter) as the
    // effective value, so a loose host default (all.rp_filter=2) would defeat
    // the per-interface strict setting below. Pin conf.all to strict (1) too
    // so anti-spoofing holds regardless of the host's global default.
    await exec.run(["sysctl", "-qw", "net.ipv4.conf.all.rp_filter=1"]);
    await exec.run(["sysctl", "-qw", `net.ipv4.conf.${subnet.tapDevice}.rp_filter=1`]);
    await exec.run(["ip", "link", "set", "dev", subnet.tapDevice, "up"]);
  } catch (err) {
    // Half-created TAP would leak until the next boot sweep — reclaim now
    // (a no-op error when the batch failed on the very first line).
    await deleteTap(exec, subnet.tapDevice).catch(() => {});
    throw err;
  }
}

export async function deleteTap(exec: HostExec, tapDevice: string): Promise<void> {
  await exec.run(["ip", "link", "del", tapDevice]);
}

/** List existing `afc*` TAP devices (orphan sweep). */
export async function listTapDevices(exec: HostExec): Promise<string[]> {
  const out = await exec.run(["ip", "-j", "link", "show"]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const names: string[] = [];
  for (const entry of parsed) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      "ifname" in entry &&
      typeof (entry as { ifname: unknown }).ifname === "string"
    ) {
      const name = (entry as { ifname: string }).ifname;
      if (
        name.startsWith(TAP_DEVICE_PREFIX) &&
        /^\d+$/.test(name.slice(TAP_DEVICE_PREFIX.length))
      ) {
        names.push(name);
      }
    }
  }
  return names;
}
