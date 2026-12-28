// SPDX-License-Identifier: Apache-2.0

/**
 * Guest firewall (nftables `inet` family), default-deny on egress, and the
 * guest layout it is keyed on (uids, ports, the workspace) — the pure
 * script builder the supervisor applies before the sidecar starts. No
 * imports beyond the type-only wire contract, so the supervisor bundle
 * stays self-contained.
 */

import type { GuestNetworkConfig } from "./guest-config.ts";

/** The sidecar's uid. Its env (the run token, the control bearer) is readable by it and root only. */
export const GUEST_SIDECAR_UID = "1000";

/**
 * The sidecar's control port (`/health`, `/mcp`, the workspace gateway) —
 * the one port the daemon's relay reaches, from the host end of the /30.
 */
export const GUEST_CONTROL_PORT = 8080;

/**
 * The sandbox workspace: a directory of the guest's tmpfs root, group
 * `workspace` with the setgid bit. The sidecar holds the group (its
 * workspace gateway serves the directory); a runner holds it only when the
 * runner-exec wrapper grants it (the integration opted into /workspace).
 */
export const GUEST_WORKSPACE_PATH = "/workspace";
export const GUEST_WORKSPACE_GID = "1003";

/**
 * Integration runner uid pool: the sidecar gives each runner it spawns its
 * own uid from this range (through the setuid `appstrate-runner-exec`
 * wrapper), so the kernel attributes every socket to exactly one runner and
 * no runner can read a sibling's /proc/<pid>/environ. Mirrored by the
 * `RUNNER_UID_*` defines in runner-exec.c and the `runner<i>` users baked by
 * Dockerfile.rootfs — pinned together by runner-uid-contract.test.ts.
 */
export const GUEST_RUNNER_UID_FIRST = 1100;
export const GUEST_RUNNER_UID_COUNT = 64;
/** The pool as an inclusive `first-last` range — nft syntax and the sidecar's `APPSTRATE_RUNNER_UIDS`. */
export const GUEST_RUNNER_UIDS = `${GUEST_RUNNER_UID_FIRST}-${GUEST_RUNNER_UID_FIRST + GUEST_RUNNER_UID_COUNT - 1}`;

/**
 * Firecracker MMDS link-local service address (matches the host-side
 * mmds-config in vm-config.ts). The credential broker serves the sandbox's
 * secrets here; the supervisor fetches them at boot, then the firewall
 * drops all further access.
 */
export const MMDS_IPV4_ADDRESS = "169.254.169.254";

/**
 * Egress — the `output` chain's policy is DROP with an explicit allowlist,
 * so no uid egresses unless a rule names it:
 *
 *   - the sidecar's control port is closed to the runner pool, whatever
 *     address it dials (127.0.0.1 or the guest's own eth0 address both
 *     route over `lo`). This comes before the loopback accept.
 *   - runners share the guest's one network namespace, where under Docker
 *     each has its own; loopback is therefore narrowed for the pool to what
 *     a runner needs — the sidecar's listeners (its own per-runner egress
 *     listener, or for a `network: "proxy"` runner its own forward proxy,
 *     both on an ephemeral 127.0.0.1 port; the transparent plane) and its
 *     own sockets:
 *       · loopback TCP is decided per CONNECTION, in its conntrack mark,
 *         never per packet. A runner's new connection records its uid in
 *         the mark. The listener's SYN-ACK is the one packet that names
 *         the listener's owner (the kernel attributes it to the listener's
 *         socket), and it marks the connection admitted (bit
 *         `LOOPBACK_ADMITTED`) when that owner is outside the pool, or is
 *         the very runner whose uid the mark holds (set `runner_self`).
 *         Past its opening SYN, a loopback TCP packet passes only on an
 *         admitted connection: a runner reaches its own loopback listener,
 *         never a sibling's — nor does any other uid, the sidecar
 *         included, which never dials a runner (it talks to each over
 *         stdio). A packet without a socket (a SYN cookie's SYN-ACK, a
 *         TIME_WAIT ACK) names no owner, so it admits nothing; it passes
 *         only on a connection already admitted. SYN cookies are off in
 *         the guest (init.sh), so a flooded listener drops a SYN instead
 *         of answering it socketless. A RST passes on any connection: it
 *         carries no data and opens nothing, and dropping it would turn a
 *         refused loopback connect into a hang;
 *       · the pool's UDP over loopback carries DNS only (port 53, the
 *         sidecar's responder): a datagram names no connection whose
 *         initiator a mark could record;
 *       · no other protocol over loopback.
 *     Not reachable by nftables: an abstract unix socket, which a sibling
 *     shares in one namespace; and which sidecar-owned listener a runner
 *     dials — every per-runner listener is the sidecar's uid on a port it
 *     picks at spawn, so the ruleset cannot tell a runner's own from a
 *     sibling's. Each such listener admits only its runner: it attributes
 *     the peer socket to a uid (`/proc/net/tcp`) and refuses any other.
 *   - loopback: otherwise allowed — this is the accept that carries a
 *     runner to its sidecar listeners, forward proxies included.
 *   - root (supervisor): allowed — it is the trust anchor of the guest.
 *   - sidecar uid: full egress (it fetches bundles from the platform and
 *     runs every runner's egress listener).
 *   - runner uid pool: loopback only, plus its redirected DNS (below). A
 *     runner's only exits are the sidecar's per-runner listeners, which
 *     apply the egress allowlist and the refusals of the Docker backend
 *     (private, link-local and metadata addresses, the sidecar's own
 *     listeners, the platform API); proxy-unaware clients reach them
 *     through the sidecar's transparent plane (DNS answered with
 *     127.0.0.1, SNI/Host splicers on 127.0.0.1:443/:80).
 *   - everything else — any uid, any socketless packet — is dropped.
 *
 *   - the guest kernel's RST for the control port, toward the host end of
 *     the /30 only: a refused relay connection fails at once.
 *
 * Ingress — the `input` chain admits, on eth0, only the replies to the
 * guest's own connections and the daemon's relay: TCP from the host end of
 * the /30 to the control port. Nothing else reaches a guest listener from
 * outside, so a runner's listener is never exposed to the host network.
 *
 * DNS: /etc/resolv.conf is shared with the sidecar, which needs real
 * resolvers, so the runners' lookups are steered per uid in the kernel
 * instead — the `output_nat` chain redirects the pool's UDP/53 to the
 * sidecar's responder on 127.0.0.1:53, which never forwards a query, so DNS
 * is no exfiltration channel. Runner TCP/53 is simply dropped. NAT runs
 * before the filter chain but the packet keeps the output interface it was
 * first routed to (eth0), so the redirected flow needs its own accept.
 *
 * NAT is decided on a flow's first packet and conntrack replays it on every
 * later one, whatever its uid. The runners and the sidecar share a source
 * address and resolvers, so a source port reused within conntrack's UDP
 * timeout would give one the other's flow: the sidecar's lookup redirected
 * and answered 127.0.0.1, a runner's left unredirected and dropped. The
 * `output_raw` chain, ahead of conntrack, therefore tracks the redirected
 * flows in a zone of their own (`RUNNER_DNS_ZONE`). The zone covers the
 * original direction only: the responder's reply is the sidecar's packet, so
 * it is looked up in the default zone.
 */
/**
 * The conntrack mark bit of an admitted loopback TCP connection. The low
 * bits hold the uid of the runner that opened it (the pool sits far below
 * this bit), so a mark is `uid` until the listener's SYN-ACK admits it.
 */
export const LOOPBACK_ADMITTED = 0x10000;

/** The conntrack zone of the runner pool's redirected DNS; every other flow is in the default zone, 0. */
const RUNNER_DNS_ZONE = 1;

export function buildGuestFirewallScript(network: GuestNetworkConfig): string {
  const pool = Array.from({ length: GUEST_RUNNER_UID_COUNT }, (_, i) => GUEST_RUNNER_UID_FIRST + i);
  const runnerDns = `meta skuid ${GUEST_RUNNER_UIDS} udp dport 53`;
  const admitted = `0x${LOOPBACK_ADMITTED.toString(16).padStart(8, "0")}`;
  return [
    `table inet appstrate_guest {`,
    `  set runner_self {`,
    `    type uid . mark`,
    `    elements = { ${pool.map((uid) => `${uid} . ${uid}`).join(", ")} }`,
    `  }`,
    `  chain input {`,
    `    type filter hook input priority filter; policy accept;`,
    `    iifname != "eth0" accept`,
    `    ct state established,related accept`,
    `    ip saddr ${network.host_ip} tcp dport ${GUEST_CONTROL_PORT} accept`,
    `    drop`,
    `  }`,
    `  chain output {`,
    `    type filter hook output priority filter; policy drop;`,
    // Credential broker: by the time this firewall is applied the
    // supervisor has already fetched the sandbox's secrets from MMDS. Slam
    // the link-local metadata address shut for EVERY uid — including root —
    // so no process can ever read the credential store back. First rule =
    // highest precedence (drops before the skuid-0/sidecar accepts below).
    // Unconditional: in config-drive mode MMDS is not even configured, so
    // this is a harmless belt-and-suspenders (the host forward chain also
    // drops 169.254/16).
    `    ip daddr ${MMDS_IPV4_ADDRESS} drop`,
    `    meta skuid ${GUEST_RUNNER_UIDS} tcp dport ${GUEST_CONTROL_PORT} drop`,
    `    meta skuid ${GUEST_RUNNER_UIDS} ct state new ct mark set meta skuid`,
    `    oifname "lo" tcp flags & (syn | ack) == syn | ack meta skuid . ct mark @runner_self ct mark set ct mark or ${admitted}`,
    `    oifname "lo" tcp flags & (syn | ack) == syn | ack meta skuid != ${GUEST_RUNNER_UIDS} ct mark set ct mark or ${admitted}`,
    `    oifname "lo" tcp flags & (syn | ack) == syn ct state new accept`,
    `    oifname "lo" tcp flags & rst == rst accept`,
    `    oifname "lo" meta l4proto tcp ct mark & ${admitted} == ${admitted} accept`,
    `    oifname "lo" meta l4proto tcp drop`,
    `    oifname "lo" meta skuid ${GUEST_RUNNER_UIDS} udp dport != 53 drop`,
    `    oifname "lo" meta skuid ${GUEST_RUNNER_UIDS} meta l4proto != { tcp, udp } drop`,
    `    oifname "lo" accept`,
    // The guest kernel's own RST for the control port (nothing listening
    // there yet, a connection the sidecar no longer holds) leaves with no
    // socket, so no uid rule passes it: let it reach the daemon's relay,
    // which otherwise waits out its timeout on a refused connection.
    `    oifname "eth0" ip daddr ${network.host_ip} tcp sport ${GUEST_CONTROL_PORT} tcp flags & rst == rst accept`,
    `    meta skuid 0 accept`,
    `    meta skuid ${GUEST_SIDECAR_UID} accept`,
    `    meta skuid ${GUEST_RUNNER_UIDS} ip daddr 127.0.0.1 udp dport 53 accept`,
    `  }`,
    `  chain output_raw {`,
    `    type filter hook output priority raw; policy accept;`,
    `    ${runnerDns} ct original zone set ${RUNNER_DNS_ZONE}`,
    `  }`,
    `  chain output_nat {`,
    `    type nat hook output priority -100; policy accept;`,
    `    ${runnerDns} redirect to :53`,
    `  }`,
    `}`,
    ``,
  ].join("\n");
}
