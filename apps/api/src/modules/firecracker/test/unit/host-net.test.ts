// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  buildNftScript,
  createTap,
  deleteTap,
  hostHasIpv6Stack,
  listTapDevices,
  setupHostNetwork,
  teardownHostNetwork,
  type GuestPlatformEndpoint,
} from "../../host-net.ts";
import { subnetForIndex } from "../../subnet.ts";
import { fakeHostExec as fakeExec } from "../helpers/fake-host-exec.ts";

const PARAMS = {
  subnetCidr: "10.231.0.0/16",
  platform: { kind: "lo_alias", ip: "10.231.255.1", port: 3000 } as GuestPlatformEndpoint,
  egressDenyCidrs: ["169.254.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
  daemonUid: 0,
  ipv6: true,
};

/** The IPv6 table every script carries: nothing crosses a TAP, either way. */
const IP6_TABLE = [
  "table ip6 appstrate_fc {",
  "  chain input {",
  "    type filter hook input priority filter; policy accept;",
  '    iifname "afc*" drop',
  "  }",
  "  chain forward {",
  "    type filter hook forward priority filter; policy accept;",
  '    iifname "afc*" drop',
  '    oifname "afc*" drop',
  "  }",
  "  chain output {",
  "    type filter hook output priority filter; policy accept;",
  '    oifname "afc*" drop',
  "  }",
  "}",
];

describe("buildNftScript", () => {
  const script = buildNftScript(PARAMS);

  it("is idempotent (add+delete pair — portable, unlike `destroy` which needs nft >= 1.0.8)", () => {
    expect(
      script.startsWith(
        "add table ip appstrate_fc\ndelete table ip appstrate_fc\n" +
          "add table ip6 appstrate_fc\ndelete table ip6 appstrate_fc\n",
      ),
    ).toBe(true);
    expect(script).not.toContain("destroy table");
  });

  it("drops every IPv6 packet on a TAP, in input, forward and output", () => {
    expect(script.slice(script.indexOf("table ip6 appstrate_fc {"))).toBe(
      [...IP6_TABLE, ""].join("\n"),
    );
  });

  it("allows guests to reach ONLY the platform endpoint on the host", () => {
    const inputIdx = script.indexOf("chain input");
    const accept = script.indexOf(`ip daddr 10.231.255.1 tcp dport 3000 accept`);
    const drop = script.indexOf(`iifname "afc*" drop`);
    expect(accept).toBeGreaterThan(inputIdx);
    // The accept must precede the catch-all drop.
    expect(drop).toBeGreaterThan(accept);
  });

  it("lets in only the replies of the daemon's own control-port connections, before the drop", () => {
    const input = script.slice(script.indexOf("chain input"), script.indexOf("chain forward"));
    const reply = input.indexOf(`iifname "afc*" tcp sport 8080 ct state established accept`);
    expect(reply).toBeGreaterThan(-1);
    expect(reply).toBeLessThan(input.indexOf(`iifname "afc*" drop`));
    // Established only: never `new`, never `related`.
    expect(input).not.toContain("ct state new");
    expect(input).not.toContain("established,related");
  });

  it("lets only the daemon's uid open a connection to a guest's control port", () => {
    const output = buildNftScript({ ...PARAMS, daemonUid: 990 }).split("chain output")[1] ?? "";
    expect(output).toContain(`oifname "afc*" tcp dport 8080 meta skuid != 990 drop`);
  });

  it("blocks guest↔guest traffic before allowing egress forwarding", () => {
    const interVm = script.indexOf(`iifname "afc*" oifname "afc*" drop`);
    const egress = script.indexOf(`iifname "afc*" accept`);
    expect(interVm).toBeGreaterThan(-1);
    expect(egress).toBeGreaterThan(interVm);
  });

  it("masquerades the run subnets on the way out", () => {
    expect(script).toContain(`ip saddr 10.231.0.0/16 oifname != "afc*" masquerade`);
  });

  it("drops guest egress to metadata + private ranges BEFORE the forward accept", () => {
    const deny = script.indexOf(
      `iifname "afc*" ip daddr { 169.254.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 } drop`,
    );
    const egress = script.indexOf(`iifname "afc*" accept`);
    expect(deny).toBeGreaterThan(-1);
    expect(deny).toBeLessThan(egress);
  });

  it("omits the deny rule when the list is empty (operator opt-out)", () => {
    const open = buildNftScript({ ...PARAMS, egressDenyCidrs: [] });
    expect(open).not.toContain("ip daddr {");
  });
});

describe("buildNftScript with a jailed-VMM uid range (escaped-VMM output guard)", () => {
  const RANGE = { base: 200_000, hi: 200_016 };
  const script = buildNftScript({ ...PARAMS, vmmUidRange: RANGE });
  const guardRule = `    meta skuid 200000-200016 drop`;

  it("drops ALL IPv4 and IPv6 traffic a VMM uid originates, whatever its destination", () => {
    const ip4Output = script.slice(
      script.indexOf("chain output"),
      script.indexOf("chain postrouting"),
    );
    const ip6Output = script.slice(script.indexOf("table ip6 appstrate_fc {"));
    expect(ip4Output.split("\n")).toContain(guardRule);
    expect(ip6Output.split("\n")).toContain(guardRule);
    // No destination qualifier: an escaped VMM reaches nothing, the
    // internet included.
    expect(script).not.toContain("meta skuid 200000-200016 ip daddr");
  });

  it("guards the same whatever the operator's deny list", () => {
    const open = buildNftScript({ ...PARAMS, egressDenyCidrs: [], vmmUidRange: RANGE });
    expect(open.split(guardRule).length - 1).toBe(2);
  });

  it("omits the VMM guard without a uid range (jailer off — VMM runs as the daemon uid)", () => {
    expect(buildNftScript(PARAMS)).not.toContain("meta skuid 200000");
  });

  it("dies with the table (no separate teardown needed): the chain lives inside appstrate_fc", () => {
    // Structural: the output chain sits between the table's braces, so the
    // add+delete idempotency pair and teardownHostNetwork cover it.
    const tableOpen = script.indexOf("table ip appstrate_fc {");
    const tableClose = script.lastIndexOf("}");
    const chainIdx = script.indexOf("chain output");
    expect(chainIdx).toBeGreaterThan(tableOpen);
    expect(chainIdx).toBeLessThan(tableClose);
  });
});

describe("buildNftScript with a remote platform (forward endpoint)", () => {
  const FORWARD: GuestPlatformEndpoint = { kind: "forward", ip: "172.17.0.1", port: 3000 };
  const script = buildNftScript({ ...PARAMS, platform: FORWARD });
  const inputRule = `iifname "afc*" ip daddr 172.17.0.1 tcp dport 3000 accept`;
  // The forward copy matches the conntrack ORIGINAL tuple: when the platform
  // endpoint is a docker-published port on this host, docker's DNAT rewrites
  // the destination before the forward hook, so a plain `ip daddr` match
  // would never fire there.
  const forwardRule = `iifname "afc*" ct original ip daddr 172.17.0.1 ct original proto-dst 3000 accept`;

  it("accepts guest→platform in BOTH input and forward chains (topology-agnostic)", () => {
    const inputCopy = script.indexOf(inputRule);
    const forwardCopy = script.indexOf(forwardRule);
    expect(inputCopy).toBeGreaterThan(-1);
    expect(forwardCopy).toBeGreaterThan(inputCopy);
    expect(inputCopy).toBeGreaterThan(script.indexOf("chain input"));
    expect(forwardCopy).toBeGreaterThan(script.indexOf("chain forward"));
  });

  it("beats the guest→host catch-all drop (input) and the deny-CIDR drop (forward)", () => {
    const inputCopy = script.indexOf(inputRule);
    const forwardCopy = script.indexOf(forwardRule);
    // Input copy before the guest→host catch-all drop — platform
    // reachability is unconditional, like the lo-alias accept.
    expect(inputCopy).toBeLessThan(script.indexOf(`iifname "afc*" drop`));
    // Forward copy before the egress deny-CIDR drop: 172.17.0.1 is inside
    // 172.16.0.0/12, which would otherwise drop it (a drop in ANY hooked
    // table is final — the accept must win by order inside this one).
    expect(forwardCopy).toBeLessThan(script.indexOf("ip daddr {"));
  });

  it("opens neither the loopback alias nor anything else on the host but the remote endpoint", () => {
    expect(script).not.toContain("10.231.255.1");
    const input = script.slice(script.indexOf("chain input"), script.indexOf("chain forward"));
    expect(input.match(/ accept$/gm)?.length).toBe(2);
    expect(input).toContain(inputRule);
  });

  it("pins the whole remote-platform script", () => {
    expect(script).toBe(
      [
        "add table ip appstrate_fc",
        "delete table ip appstrate_fc",
        "add table ip6 appstrate_fc",
        "delete table ip6 appstrate_fc",
        "table ip appstrate_fc {",
        "  chain input {",
        "    type filter hook input priority filter; policy accept;",
        '    iifname "afc*" ip daddr 172.17.0.1 tcp dport 3000 accept',
        '    iifname "afc*" tcp sport 8080 ct state established accept',
        '    iifname "afc*" drop',
        "  }",
        "  chain forward {",
        "    type filter hook forward priority filter; policy accept;",
        '    iifname "afc*" oifname "afc*" drop',
        '    iifname "afc*" ct original ip daddr 172.17.0.1 ct original proto-dst 3000 accept',
        '    iifname "afc*" ip daddr { 169.254.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 } drop',
        '    iifname "afc*" accept',
        '    oifname "afc*" ct state established,related accept',
        '    oifname "afc*" drop',
        "  }",
        "  chain output {",
        "    type filter hook output priority filter; policy accept;",
        '    oifname "afc*" tcp dport 8080 meta skuid != 0 drop',
        "  }",
        "  chain postrouting {",
        "    type nat hook postrouting priority srcnat; policy accept;",
        '    ip saddr 10.231.0.0/16 oifname != "afc*" masquerade',
        "  }",
        "}",
        ...IP6_TABLE,
        "",
      ].join("\n"),
    );
  });

  it("pins the whole loopback-alias script (dev smoke-harness topology): the alias, input only", () => {
    expect(buildNftScript(PARAMS)).toBe(
      [
        "add table ip appstrate_fc",
        "delete table ip appstrate_fc",
        "add table ip6 appstrate_fc",
        "delete table ip6 appstrate_fc",
        "table ip appstrate_fc {",
        "  chain input {",
        "    type filter hook input priority filter; policy accept;",
        '    iifname "afc*" ip daddr 10.231.255.1 tcp dport 3000 accept',
        '    iifname "afc*" tcp sport 8080 ct state established accept',
        '    iifname "afc*" drop',
        "  }",
        "  chain forward {",
        "    type filter hook forward priority filter; policy accept;",
        '    iifname "afc*" oifname "afc*" drop',
        '    iifname "afc*" ip daddr { 169.254.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 } drop',
        '    iifname "afc*" accept',
        '    oifname "afc*" ct state established,related accept',
        '    oifname "afc*" drop',
        "  }",
        "  chain output {",
        "    type filter hook output priority filter; policy accept;",
        '    oifname "afc*" tcp dport 8080 meta skuid != 0 drop',
        "  }",
        "  chain postrouting {",
        "    type nat hook postrouting priority srcnat; policy accept;",
        '    ip saddr 10.231.0.0/16 oifname != "afc*" masquerade',
        "  }",
        "}",
        ...IP6_TABLE,
        "",
      ].join("\n"),
    );
  });

  it("without an IPv6 stack: the same IPv4 table, and no ip6 table nor its add/delete pair", () => {
    const withStack = buildNftScript(PARAMS);
    const without = buildNftScript({ ...PARAMS, ipv6: false });
    expect(without).not.toContain("ip6");
    expect(without).toBe(
      withStack
        .replace("add table ip6 appstrate_fc\ndelete table ip6 appstrate_fc\n", "")
        .replace(IP6_TABLE.join("\n") + "\n", ""),
    );
    // The jailed-VMM guard stays in the IPv4 output chain.
    expect(
      buildNftScript({ ...PARAMS, ipv6: false, vmmUidRange: { base: 200000, hi: 200064 } }),
    ).toContain("    meta skuid 200000-200064 drop");
  });

  it("is applied by setupHostNetwork without binding the loopback alias", async () => {
    const { exec, calls } = fakeExec();
    await setupHostNetwork(exec, { ...PARAMS, platform: FORWARD });
    expect(calls.slice(0, 2).map((c) => c.cmd.join(" "))).toEqual([
      "sysctl -qw net.ipv4.ip_forward=1",
      "nft -f -",
    ]);
    expect(calls[1]?.stdin).toBe(script);
    expect(calls.some((c) => c.cmd.includes("lo"))).toBe(false);
  });

  it("fails the setup when the kernel refuses the rules (fail closed)", async () => {
    const { exec } = fakeExec((cmd) =>
      cmd[0] === "nft" ? new Error("Error: Could not process rule") : "",
    );
    await expect(setupHostNetwork(exec, { ...PARAMS, platform: FORWARD })).rejects.toThrow(
      /Could not process rule/,
    );
  });
});

describe("hostHasIpv6Stack", () => {
  const probe = (tree: boolean, socket: boolean) => {
    const asked: string[] = [];
    return {
      asked,
      probe: {
        sysctlTreePresent: async () => (asked.push("tree"), tree),
        bindsIpv6Socket: async () => (asked.push("socket"), socket),
      },
    };
  };

  it("a present sysctl tree is a stack, whatever a socket would say (net.ipv6.conf.*.disable_ipv6=1 included)", async () => {
    const { asked, probe: p } = probe(true, false);
    expect(await hostHasIpv6Stack(p)).toBe(true);
    expect(asked).toEqual(["tree"]);
  });

  it("no tree but a bindable AF_INET6 socket (a module the attempt just loaded) is a stack", async () => {
    expect(await hostHasIpv6Stack(probe(false, true).probe)).toBe(true);
  });

  it("no stack only when both fail (ipv6.disable=1, module refused or not built)", async () => {
    expect(await hostHasIpv6Stack(probe(false, false).probe)).toBe(false);
  });

  it("the kernel probe reads this host, which has an IPv6 stack, as having one", async () => {
    expect(await hostHasIpv6Stack()).toBe(true);
  });
});

describe("teardownHostNetwork", () => {
  it("deletes the nft table and removes the iptables FORWARD accepts", async () => {
    // -C probes succeed (rules present) → both deletes issued.
    const { exec, calls } = fakeExec();
    await teardownHostNetwork(exec);
    expect(calls.map((c) => c.cmd.join(" "))).toEqual([
      "nft delete table ip appstrate_fc",
      "nft delete table ip6 appstrate_fc",
      "iptables -C FORWARD -i afc+ -j ACCEPT",
      "iptables -D FORWARD -i afc+ -j ACCEPT",
      "iptables -C FORWARD -o afc+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
      "iptables -D FORWARD -o afc+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
    ]);
  });

  it("skips deletes for rules that are already gone", async () => {
    const { exec, calls } = fakeExec((cmd) =>
      cmd[0] === "iptables" && cmd[1] === "-C" ? new Error("no match") : "",
    );
    await teardownHostNetwork(exec);
    const deletes = calls.filter((c) => c.cmd[0] === "iptables" && c.cmd[1] === "-D");
    expect(deletes).toEqual([]);
  });

  it("tolerates a host without iptables entirely", async () => {
    const { exec } = fakeExec((cmd) =>
      cmd[0] === "iptables" ? new Error("iptables: command not found") : "",
    );
    await expect(teardownHostNetwork(exec)).resolves.toBeUndefined();
  });

  it("completes when the ip6 table was never created (a host without IPv6)", async () => {
    const { exec, calls } = fakeExec((cmd) =>
      cmd.join(" ") === "nft delete table ip6 appstrate_fc"
        ? new Error("Error: Could not process rule: No such file or directory")
        : "",
    );
    await expect(teardownHostNetwork(exec)).resolves.toBeUndefined();
    expect(calls.at(-1)?.cmd.join(" ")).toBe(
      "iptables -D FORWARD -o afc+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
    );
  });
});

describe("setupHostNetwork", () => {
  it("binds the alias, enables forwarding, applies the firewall atomically", async () => {
    const { exec, calls } = fakeExec();
    await setupHostNetwork(exec, PARAMS);
    expect(calls.slice(0, 3).map((c) => c.cmd.join(" "))).toEqual([
      "ip addr replace 10.231.255.1/32 dev lo",
      "sysctl -qw net.ipv4.ip_forward=1",
      "nft -f -",
    ]);
    expect(calls[2]?.stdin).toBe(buildNftScript(PARAMS));
  });

  it("never loosens rp_filter host-wide (anti-spoofing is per-TAP, strict)", async () => {
    const { exec, calls } = fakeExec();
    await setupHostNetwork(exec, PARAMS);
    expect(calls.some((c) => c.cmd.join(" ").includes("conf.all.rp_filter"))).toBe(false);
  });

  it("whitelists TAP forwarding in the iptables pipeline (Docker coexistence)", async () => {
    // -C probes fail (rules absent) → both inserts issued.
    const { exec, calls } = fakeExec((cmd) =>
      cmd[0] === "iptables" && cmd[1] === "-C" ? new Error("no match") : "",
    );
    await setupHostNetwork(exec, PARAMS);
    const iptables = calls.filter((c) => c.cmd[0] === "iptables").map((c) => c.cmd.join(" "));
    expect(iptables).toEqual([
      "iptables -C FORWARD -i afc+ -j ACCEPT",
      "iptables -I FORWARD -i afc+ -j ACCEPT",
      "iptables -C FORWARD -o afc+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
      "iptables -I FORWARD -o afc+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
    ]);
  });

  it("skips inserts when the rules already exist", async () => {
    const { exec, calls } = fakeExec();
    await setupHostNetwork(exec, PARAMS);
    const inserts = calls.filter((c) => c.cmd[0] === "iptables" && c.cmd[1] === "-I");
    expect(inserts).toEqual([]);
  });

  it("tolerates a host without iptables entirely", async () => {
    const { exec } = fakeExec((cmd) =>
      cmd[0] === "iptables" ? new Error("iptables: command not found") : "",
    );
    await expect(setupHostNetwork(exec, PARAMS)).resolves.toBeUndefined();
  });
});

describe("createTap / deleteTap", () => {
  const subnet = subnetForIndex("10.231.0.0/16", 3);

  it("creates and addresses the device, disables IPv6 and pins strict rp_filter, and only then brings it up", async () => {
    const { exec, calls } = fakeExec();
    await createTap(exec, subnet, { ipv6: true });
    expect(calls.map((c) => c.cmd.join(" "))).toEqual([
      "ip -batch -",
      // Before the device is up: it never gets an IPv6 link-local address.
      "sysctl -qw net.ipv6.conf.afc3.disable_ipv6=1",
      // Effective rp_filter is max(conf.all, conf.<iface>) — a loose host
      // default (all=2) would override the per-interface strict value, so
      // conf.all is pinned strict (1) alongside the TAP.
      "sysctl -qw net.ipv4.conf.all.rp_filter=1",
      // L3 anti-spoofing: the kernel drops guest packets whose source
      // doesn't route back through this TAP (another guest's IP, any
      // foreign IP).
      "sysctl -qw net.ipv4.conf.afc3.rp_filter=1",
      "ip link set dev afc3 up",
    ]);
    expect(calls[0]?.stdin).toBe(
      "tuntap add dev afc3 mode tap\naddr add 10.231.0.13/30 dev afc3\n",
    );
  });

  it("creates the TAP owned by the jail uid when ownerUid is given (jailer mode)", async () => {
    // TUNSETIFF on an existing device needs CAP_NET_ADMIN unless the
    // caller matches the device owner — the jailed VMM (unprivileged
    // per-VM uid) can only attach to a TAP born as its own.
    const { exec, calls } = fakeExec();
    await createTap(exec, subnet, { ownerUid: 64_003, ipv6: true });
    expect(calls[0]?.stdin).toBe(
      "tuntap add dev afc3 mode tap user 64003\naddr add 10.231.0.13/30 dev afc3\n",
    );
  });

  it("reclaims a half-created TAP when the batch fails", async () => {
    const { exec, calls } = fakeExec((cmd) => (cmd[1] === "-batch" ? new Error("boom") : ""));
    await expect(createTap(exec, subnet, { ipv6: true })).rejects.toThrow("boom");
    expect(calls.at(-1)?.cmd.join(" ")).toBe("ip link del afc3");
  });

  it("never brings up a TAP whose IPv6 the kernel refused to disable, and reclaims it", async () => {
    const { exec, calls } = fakeExec((cmd) =>
      cmd.join(" ").includes("disable_ipv6") ? new Error("no such key") : "",
    );
    await expect(createTap(exec, subnet, { ipv6: true })).rejects.toThrow("no such key");
    expect(calls.some((c) => c.cmd.join(" ") === "ip link set dev afc3 up")).toBe(false);
    expect(calls.at(-1)?.cmd.join(" ")).toBe("ip link del afc3");
  });

  it("on a host without an IPv6 stack, sets no IPv6 key and keeps every IPv4 step", async () => {
    const { exec, calls } = fakeExec();
    await createTap(exec, subnet, { ipv6: false });
    expect(calls.map((c) => c.cmd.join(" "))).toEqual([
      "ip -batch -",
      "sysctl -qw net.ipv4.conf.all.rp_filter=1",
      "sysctl -qw net.ipv4.conf.afc3.rp_filter=1",
      "ip link set dev afc3 up",
    ]);
  });

  it("reclaims the TAP when the rp_filter sysctl fails (anti-spoofing is mandatory)", async () => {
    const { exec, calls } = fakeExec((cmd) => (cmd[0] === "sysctl" ? new Error("denied") : ""));
    await expect(createTap(exec, subnet, { ipv6: true })).rejects.toThrow("denied");
    expect(calls.at(-1)?.cmd.join(" ")).toBe("ip link del afc3");
  });

  it("delete is a single link del", async () => {
    const { exec, calls } = fakeExec();
    await deleteTap(exec, "afc3");
    expect(calls.map((c) => c.cmd.join(" "))).toEqual(["ip link del afc3"]);
  });
});

describe("listTapDevices", () => {
  it("returns only appstrate TAP devices", async () => {
    const links = JSON.stringify([
      { ifname: "lo" },
      { ifname: "afc1" },
      { ifname: "afc22" },
      { ifname: "afcx" }, // prefix but not an index → not ours
      { ifname: "docker0" },
    ]);
    const { exec } = fakeExec(() => links);
    expect(await listTapDevices(exec)).toEqual(["afc1", "afc22"]);
  });

  it("tolerates unparseable output", async () => {
    const { exec } = fakeExec(() => "not-json");
    expect(await listTapDevices(exec)).toEqual([]);
  });
});
