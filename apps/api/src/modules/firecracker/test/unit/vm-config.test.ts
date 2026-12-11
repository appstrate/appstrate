// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { buildGuestConfig, buildKernelBootArgs, buildVmConfig, vmSizing } from "../../vm-config.ts";
import { subnetForIndex } from "../../subnet.ts";

const SUBNET = subnetForIndex("10.231.0.0/16", 7);

describe("buildKernelBootArgs", () => {
  it("wires static guest networking + the appstrate init", () => {
    const args = buildKernelBootArgs(SUBNET);
    expect(args).toContain(`ip=${SUBNET.guestIp}::${SUBNET.hostIp}:255.255.255.252::eth0:off`);
    expect(args).toContain("init=/sbin/appstrate-init");
    expect(args).toContain("console=ttyS0");
    // reboot=k panic=1: guest poweroff/panic must terminate the VMM.
    expect(args).toContain("reboot=k");
    expect(args).toContain("panic=1");
    // Host + guest firewalls are IPv4-only — the guest gets no v6 stack.
    expect(args).toContain("ipv6.disable=1");
  });

  it("trims boot latency (quiet console, no PS/2 probing, RDRAND-seeded CRNG)", () => {
    const args = buildKernelBootArgs(SUBNET);
    expect(args).toContain("quiet");
    expect(args).toContain("loglevel=1");
    expect(args).toContain("i8042.noaux");
    expect(args).toContain("i8042.dumbkbd");
    expect(args).toContain("random.trust_cpu=on");
  });
});

describe("buildVmConfig", () => {
  const config = buildVmConfig({
    kernelPath: "/data/vmlinux",
    rootfsPath: "/data/rootfs.ext4",
    configDrivePath: "/runs/run_1/config.img",
    bootArgs: "console=ttyS0",
    subnet: SUBNET,
    vcpuCount: 2,
    memSizeMib: 2048,
  });

  it("attaches the shared rootfs read-only", () => {
    const drives = config.drives as Array<Record<string, unknown>>;
    expect(drives[0]).toMatchObject({
      drive_id: "rootfs",
      is_root_device: true,
      is_read_only: true,
    });
  });

  it("attaches the config drive as a read-only secondary device", () => {
    const drives = config.drives as Array<Record<string, unknown>>;
    expect(drives[1]).toMatchObject({
      drive_id: "config",
      is_root_device: false,
      is_read_only: true,
      path_on_host: "/runs/run_1/config.img",
    });
  });

  it("passes caller-mapped paths through verbatim (jailer mode feeds chroot-relative paths)", () => {
    // Path mapping is the caller's contract: a jailed spawn references
    // everything chroot-relative (firecracker resolves after
    // pivot_root); the builder must never resolve or rewrite.
    const jailed = buildVmConfig({
      kernelPath: "/vmlinux",
      rootfsPath: "/rootfs.ext4",
      configDrivePath: "/config.img",
      bootArgs: "console=ttyS0",
      subnet: SUBNET,
      vcpuCount: 2,
      memSizeMib: 1024,
    });
    expect((jailed["boot-source"] as Record<string, unknown>).kernel_image_path).toBe("/vmlinux");
    const drives = jailed.drives as Array<Record<string, unknown>>;
    expect(drives[0]?.path_on_host).toBe("/rootfs.ext4");
    expect(drives[1]?.path_on_host).toBe("/config.img");
  });

  it("binds eth0 to the run's TAP with the derived MAC", () => {
    const ifaces = config["network-interfaces"] as Array<Record<string, unknown>>;
    expect(ifaces).toHaveLength(1);
    expect(ifaces[0]).toMatchObject({
      iface_id: "eth0",
      guest_mac: SUBNET.guestMac,
      host_dev_name: SUBNET.tapDevice,
    });
  });

  it("rate-limits every device (dual token buckets — flood/DoS bound, not QoS)", () => {
    const drives = config.drives as Array<Record<string, unknown>>;
    const ifaces = config["network-interfaces"] as Array<Record<string, unknown>>;
    for (const drive of drives) {
      const limiter = drive.rate_limiter as Record<string, unknown>;
      expect(limiter.bandwidth).toMatchObject({ refill_time: 1000 });
      expect(limiter.ops).toMatchObject({ refill_time: 1000 });
    }
    for (const dir of ["rx_rate_limiter", "tx_rate_limiter"] as const) {
      const limiter = ifaces[0]?.[dir] as Record<string, unknown>;
      expect(limiter.bandwidth).toMatchObject({ refill_time: 1000 });
      expect(limiter.ops).toMatchObject({ refill_time: 1000 });
    }
  });

  it("carries the machine sizing", () => {
    expect(config["machine-config"]).toEqual({ vcpu_count: 2, mem_size_mib: 2048 });
  });

  it("omits the MMDS config block by default (config-drive broker)", () => {
    expect(config["mmds-config"]).toBeUndefined();
  });

  it("adds the V2 MMDS config block on eth0 when the broker is mmds", () => {
    const withMmds = buildVmConfig({
      kernelPath: "/data/vmlinux",
      rootfsPath: "/data/rootfs.ext4",
      configDrivePath: "/runs/run_1/config.img",
      bootArgs: "console=ttyS0",
      subnet: SUBNET,
      vcpuCount: 2,
      memSizeMib: 2048,
      mmds: true,
    });
    expect(withMmds["mmds-config"]).toEqual({
      version: "V2",
      network_interfaces: ["eth0"],
      ipv4_address: "169.254.169.254",
    });
    // The MMDS iface_id must reference a declared network interface.
    const ifaces = withMmds["network-interfaces"] as Array<Record<string, unknown>>;
    expect(ifaces[0]?.iface_id).toBe("eth0");
  });
});

describe("vmSizing", () => {
  it("adds the sidecar + system envelope to the run size", () => {
    const sizing = vmSizing({ memoryBytes: 1536 * 1024 * 1024, nanoCpus: 2_000_000_000 });
    expect(sizing).toEqual({ vcpuCount: 3, memSizeMib: 1536 + 256 + 256 });
  });

  it("clamps vcpus to a sane range", () => {
    expect(vmSizing({ memoryBytes: 1, nanoCpus: 100 }).vcpuCount).toBe(2);
    expect(vmSizing({ memoryBytes: 1, nanoCpus: 64_000_000_000 }).vcpuCount).toBe(8);
  });

  it("sizes a sandbox without a run size from the fixed envelope", () => {
    expect(vmSizing(null)).toEqual({ vcpuCount: 2, memSizeMib: 512 + 256 + 256 });
  });
});

describe("buildGuestConfig", () => {
  const base = {
    sandboxId: "run_1",
    platformIp: "10.231.255.1",
    platformPort: 3000,
    hostIp: "10.231.0.1",
    sidecarEnv: { RUN_TOKEN: "t" },
  } as const;

  it("carries the sidecar env, the sandbox id and the host end of the /30 — and no other role", () => {
    const cfg = buildGuestConfig({ ...base, credentialSource: "inline" });
    expect(cfg).toEqual({
      sandbox_id: "run_1",
      credentials: { source: "inline" },
      network: { platform_ip: "10.231.255.1", platform_port: 3000, host_ip: "10.231.0.1" },
      sidecar: { env: { RUN_TOKEN: "t" } },
    });
  });

  it("records the credential source (mmds vs inline broker)", () => {
    expect(buildGuestConfig({ ...base, credentialSource: "mmds" }).credentials).toEqual({
      source: "mmds",
    });
    expect(buildGuestConfig({ ...base, credentialSource: "inline" }).credentials).toEqual({
      source: "inline",
    });
  });
});
