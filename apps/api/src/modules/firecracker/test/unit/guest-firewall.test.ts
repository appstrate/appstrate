// SPDX-License-Identifier: Apache-2.0

/**
 * The in-guest nftables script the supervisor applies before the sidecar
 * starts. On egress a runner uid reaches loopback (never the sidecar's
 * control port, never a sibling runner's listener, no UDP
 * but DNS) and its DNS, redirected to the sidecar's responder; on ingress eth0 admits only replies and the daemon's relay to
 * the control port. The whole ruleset is pinned so a new accept or NAT rule
 * is a visible change.
 */

import { describe, it, expect } from "bun:test";
import {
  buildGuestFirewallScript,
  GUEST_CONTROL_PORT,
  GUEST_RUNNER_UID_COUNT,
  GUEST_RUNNER_UID_FIRST,
  GUEST_RUNNER_UIDS,
  LOOPBACK_ADMITTED,
} from "../../guest/firewall.ts";

const NETWORK = { platform_ip: "10.231.255.1", platform_port: 3000, host_ip: "10.231.0.29" };

const lines = () =>
  buildGuestFirewallScript(NETWORK)
    .split("\n")
    .map((line) => line.trim());

describe("buildGuestFirewallScript", () => {
  it("pins the complete ruleset", () => {
    expect(buildGuestFirewallScript(NETWORK)).toBe(
      [
        "table inet appstrate_guest {",
        "  set runner_self {",
        "    type uid . mark",
        `    elements = { ${Array.from({ length: 64 }, (_, i) => `${1100 + i} . ${1100 + i}`).join(", ")} }`,
        "  }",
        "  chain input {",
        "    type filter hook input priority filter; policy accept;",
        '    iifname != "eth0" accept',
        "    ct state established,related accept",
        "    ip saddr 10.231.0.29 tcp dport 8080 accept",
        "    drop",
        "  }",
        "  chain output {",
        "    type filter hook output priority filter; policy drop;",
        "    ip daddr 169.254.169.254 drop",
        "    meta skuid 1100-1163 tcp dport 8080 drop",
        "    meta skuid 1100-1163 ct state new ct mark set meta skuid",
        '    oifname "lo" tcp flags & (syn | ack) == syn | ack meta skuid . ct mark @runner_self ct mark set ct mark or 0x00010000',
        '    oifname "lo" tcp flags & (syn | ack) == syn | ack meta skuid != 1100-1163 ct mark set ct mark or 0x00010000',
        '    oifname "lo" tcp flags & (syn | ack) == syn ct state new accept',
        '    oifname "lo" tcp flags & rst == rst accept',
        '    oifname "lo" meta l4proto tcp ct mark & 0x00010000 == 0x00010000 accept',
        '    oifname "lo" meta l4proto tcp drop',
        '    oifname "lo" meta skuid 1100-1163 udp dport != 53 drop',
        '    oifname "lo" meta skuid 1100-1163 meta l4proto != { tcp, udp } drop',
        '    oifname "lo" accept',
        '    oifname "eth0" ip daddr 10.231.0.29 tcp sport 8080 tcp flags & rst == rst accept',
        "    meta skuid 0 accept",
        "    meta skuid 1000 accept",
        "    meta skuid 1100-1163 ip daddr 127.0.0.1 udp dport 53 accept",
        "  }",
        "  chain output_raw {",
        "    type filter hook output priority raw; policy accept;",
        "    meta skuid 1100-1163 udp dport 53 ct original zone set 1",
        "  }",
        "  chain output_nat {",
        "    type nat hook output priority -100; policy accept;",
        "    meta skuid 1100-1163 udp dport 53 redirect to :53",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("leaves the runner pool no exit but loopback and its redirected DNS", () => {
    // Every accept a runner packet can match: uid-agnostic ones + the pool's own.
    const pool = `meta skuid ${GUEST_RUNNER_UIDS} `;
    const output = lines().slice(lines().indexOf("chain output {"));
    const runnerAccepts = output
      .slice(0, output.indexOf("}"))
      .filter((line) => line.endsWith(" accept"))
      .filter((line) => !line.includes("meta skuid") || line.startsWith(pool));
    expect(runnerAccepts).toEqual([
      'oifname "lo" tcp flags & (syn | ack) == syn ct state new accept',
      'oifname "lo" tcp flags & rst == rst accept',
      `oifname "lo" meta l4proto tcp ct mark & 0x00010000 == 0x00010000 accept`,
      'oifname "lo" accept',
      `oifname "eth0" ip daddr ${NETWORK.host_ip} tcp sport ${GUEST_CONTROL_PORT} tcp flags & rst == rst accept`,
      `${pool}ip daddr 127.0.0.1 udp dport 53 accept`,
    ]);
  });

  it("closes the sidecar's control port to the runner pool before the loopback accept", () => {
    const all = lines();
    const refusal = all.indexOf(
      `meta skuid ${GUEST_RUNNER_UIDS} tcp dport ${GUEST_CONTROL_PORT} drop`,
    );
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(all.indexOf('oifname "lo" accept'));
  });

  it("decides loopback TCP on the connection: only a SYN-ACK with an owner admits it, and nothing else passes unadmitted", () => {
    const all = lines();
    const admitted = `0x${LOOPBACK_ADMITTED.toString(16).padStart(8, "0")}`;
    const mark = all.indexOf(`meta skuid ${GUEST_RUNNER_UIDS} ct state new ct mark set meta skuid`);
    const loTcp = all.filter((line) => line.startsWith('oifname "lo" ') && line.includes("tcp"));
    // Admission: only a SYN-ACK, only with a socket owner (`meta skuid`
    // matches nothing on a socketless packet), only its own runner or a
    // non-pool owner.
    const admits = loTcp.filter((line) => line.endsWith(`ct mark set ct mark or ${admitted}`));
    expect(admits).toEqual([
      `oifname "lo" tcp flags & (syn | ack) == syn | ack meta skuid . ct mark @runner_self ct mark set ct mark or ${admitted}`,
      `oifname "lo" tcp flags & (syn | ack) == syn | ack meta skuid != ${GUEST_RUNNER_UIDS} ct mark set ct mark or ${admitted}`,
    ]);
    // Past the opening SYN and a RST, an unadmitted connection's packet is dropped.
    const gate = all.slice(
      all.indexOf(admits[1] ?? "") + 1,
      all.indexOf('oifname "lo" meta l4proto tcp drop') + 1,
    );
    expect(gate).toEqual([
      'oifname "lo" tcp flags & (syn | ack) == syn ct state new accept',
      'oifname "lo" tcp flags & rst == rst accept',
      `oifname "lo" meta l4proto tcp ct mark & ${admitted} == ${admitted} accept`,
      'oifname "lo" meta l4proto tcp drop',
    ]);
    // Every loopback TCP decision precedes the loopback accept, and the
    // runner's mark is recorded before any of them reads it.
    const loopback = all.indexOf('oifname "lo" accept');
    expect(all.indexOf(admits[0] ?? "")).toBeGreaterThan(mark);
    expect(all.indexOf('oifname "lo" meta l4proto tcp drop')).toBeLessThan(loopback);
    // The admitted bit sits above every pool uid, so a mark is `uid` until admitted.
    expect(LOOPBACK_ADMITTED).toBeGreaterThan(GUEST_RUNNER_UID_FIRST + GUEST_RUNNER_UID_COUNT);
    // The set is the pool's diagonal: each uid paired with itself, every uid once.
    const elements = (all.find((line) => line.startsWith("elements = {")) ?? "")
      .replace(/^elements = \{ | \}$/g, "")
      .split(", ");
    const pool = Array.from(
      { length: GUEST_RUNNER_UID_COUNT },
      (_, i) => `${GUEST_RUNNER_UID_FIRST + i} . ${GUEST_RUNNER_UID_FIRST + i}`,
    );
    expect(elements).toEqual(pool);
  });

  it("carries no pool UDP over loopback but DNS, and no other protocol, before the loopback accept", () => {
    const all = lines();
    const loopback = all.indexOf('oifname "lo" accept');
    const udp = all.indexOf(`oifname "lo" meta skuid ${GUEST_RUNNER_UIDS} udp dport != 53 drop`);
    const other = all.indexOf(
      `oifname "lo" meta skuid ${GUEST_RUNNER_UIDS} meta l4proto != { tcp, udp } drop`,
    );
    expect(udp).toBeGreaterThan(-1);
    expect(other).toBeGreaterThan(-1);
    expect(Math.max(udp, other)).toBeLessThan(loopback);
  });

  it("tracks every redirected DNS flow in a conntrack zone of its own, on its original direction only", () => {
    // Without the zone, a lookup of the sidecar that draws the source port a
    // runner's lookup has just used matches that flow and is redirected too.
    // The responder's reply is the sidecar's packet, in the default zone: a
    // zone on both directions would leave it unmatched.
    const all = lines();
    const redirect = all.find((line) => line.endsWith(" redirect to :53")) ?? "";
    const runnerDns = redirect.replace(/ redirect to :53$/, "");
    const raw = all.slice(all.indexOf("chain output_raw {"));
    expect(raw.slice(1, raw.indexOf("}"))).toEqual([
      // Before conntrack (priority -200): a zone set later is too late.
      "type filter hook output priority raw; policy accept;",
      `${runnerDns} ct original zone set 1`,
    ]);
    expect(all.filter((line) => line.includes(" zone "))).toHaveLength(1);
  });

  it("lets out the guest kernel's RST for the control port toward the host end of the /30 only", () => {
    const rst = lines().filter((line) => line.startsWith('oifname "eth0"'));
    expect(rst).toEqual([
      `oifname "eth0" ip daddr ${NETWORK.host_ip} tcp sport ${GUEST_CONTROL_PORT} tcp flags & rst == rst accept`,
    ]);
  });

  it("admits on eth0 only replies and the host end of the /30 on the control port", () => {
    const input = lines().slice(lines().indexOf("chain input {"));
    const rules = input.slice(2, input.indexOf("}"));
    expect(rules).toEqual([
      'iifname != "eth0" accept',
      "ct state established,related accept",
      `ip saddr ${NETWORK.host_ip} tcp dport ${GUEST_CONTROL_PORT} accept`,
      "drop",
    ]);
  });
});
