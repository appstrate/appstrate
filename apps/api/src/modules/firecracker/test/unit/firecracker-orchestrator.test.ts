// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the FirecrackerOrchestrator's host-side state machine —
 * everything that does NOT need KVM: the fail-closed initialization gate,
 * TAP/subnet rollback and index accounting, the orphan sweep's PID-reuse
 * guard, the credential broker around a stubbed VMM spawn, and shutdown
 * teardown ordering. The real boot path (config drive, guest firewall,
 * guest supervisor) is covered by the smoke harness on a real KVM host
 * (scripts/dev/smoke.ts).
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  _resetFirecrackerEnvCacheForTesting as _resetCacheForTesting,
  getFirecrackerEnv,
} from "../../runner/host-env.ts";
import { FirecrackerOrchestrator, type FirecrackerOrchestratorDeps } from "../../orchestrator.ts";
import { deriveJailId, jailChrootBase } from "../../jail.ts";
import { SandboxExistsError, startSandboxBodySchema } from "../../runner/protocol.ts";
import type { GuestConfig } from "../../guest/guest-config.ts";
import { fakeHostExec as fakeExec, defaultRespond } from "../helpers/fake-host-exec.ts";
import {
  allocateSandbox,
  installFirecrackerDataDir,
  minimalStartSpec,
  readyOrchestrator,
  reservedIndexes,
  vmsOf as vmsOfInternal,
} from "../helpers/orchestrator-fixture.ts";

/** The VmRecord fields these tests assert on (private map, read via Reflect). */
interface VmRecordView {
  stopping: boolean;
  exitedAt?: number;
}

/** Typed view over the shared Reflect accessor for this file's assertions. */
function vmsOf(orch: FirecrackerOrchestrator): Map<string, VmRecordView> {
  return vmsOfInternal<VmRecordView>(orch);
}

let dataDir: string;
installFirecrackerDataDir("fc-orch-test-", (d) => {
  dataDir = d;
});

describe("fail-closed initialization gate", () => {
  it("refuses to start a sandbox when initialize() never succeeded", async () => {
    const { exec, calls } = fakeExec();
    const orch = new FirecrackerOrchestrator({ hostExec: exec });
    // Boot's parallel init swallows initialize() errors — the run-time
    // gate is what actually keeps VMs from starting without the host
    // firewall.
    await expect(orch.startSandbox(minimalStartSpec("run_1"))).rejects.toThrow(/not initialized/);
    // Nothing was allocated behind the refusal.
    expect(calls).toHaveLength(0);
    expect(vmsOfInternal(orch).size).toBe(0);
  });
});

describe("start spec validation", () => {
  it("rejects an invalid run size or lifetime before allocating anything", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);

    await expect(
      orch.startSandbox({
        ...minimalStartSpec("run_1"),
        resources: { memoryBytes: 0, nanoCpus: 1 },
      }),
    ).rejects.toThrow(/Invalid sandbox resources/);
    await expect(
      orch.startSandbox({ ...minimalStartSpec("run_1"), maxLifetimeSeconds: 0 }),
    ).rejects.toThrow(/Invalid sandbox lifetime/);

    expect(calls).toHaveLength(0);
    expect(reservedIndexes(orch).size).toBe(0);
  });
});

describe("allocate rollback", () => {
  it("releases the subnet index and removes the run dir when TAP creation fails", async () => {
    let failTap = true;
    const { exec } = fakeExec((cmd) => {
      // TAP creation is a single `ip -batch -` run fed via stdin.
      if (failTap && cmd.join(" ") === "ip -batch -") return new Error("tap boom");
      return defaultRespond(cmd);
    });
    const orch = readyOrchestrator(exec);

    await expect(allocateSandbox(orch, "run_1")).rejects.toThrow("tap boom");

    // The failed attempt must not leak its index, its slot or its run dir.
    expect(reservedIndexes(orch).size).toBe(0);
    expect(vmsOf(orch).size).toBe(0);
    expect(await Bun.file(join(dataDir, "run_1", "state.json")).exists()).toBe(false);
    expect(await Bun.file(join(dataDir, "run_1")).exists()).toBe(false);

    // And the orchestrator still works afterwards.
    failTap = false;
    await allocateSandbox(orch, "run_2");
    expect(vmsOf(orch).has("run_2")).toBe(true);
    expect(reservedIndexes(orch).size).toBe(1);
  });
});

describe("host IPv6 stack, asked once at initialize()", () => {
  /** The firewall step of initialize(), then one TAP: what each sends to the host. */
  async function bootAndAllocate(hasIpv6: boolean) {
    const { exec, calls } = fakeExec();
    const asked: number[] = [];
    const orch = readyOrchestrator(exec, {
      hostHasIpv6: async () => (asked.push(1), hasIpv6),
    });
    const setupHostFirewall = Reflect.get(orch, "setupHostFirewall") as (
      this: unknown,
      env: unknown,
    ) => Promise<void>;
    await setupHostFirewall.call(orch, getFirecrackerEnv());
    const nft = calls.find((c) => c.cmd.join(" ") === "nft -f -")?.stdin ?? "";
    const before = calls.length;
    await allocateSandbox(orch, "run_v6");
    const tap = calls.slice(before).map((c) => c.cmd.join(" "));
    return { asked, nft, tap, exec };
  }

  it("with a stack: the ip6 table and the per-TAP IPv6 setting, as always", async () => {
    const { asked, nft, tap } = await bootAndAllocate(true);
    expect(asked).toHaveLength(1);
    expect(nft).toContain("table ip6 appstrate_fc {");
    expect(tap.some((c) => /^sysctl -qw net\.ipv6\.conf\.afc\d+\.disable_ipv6=1$/.test(c))).toBe(
      true,
    );
  });

  it("without one: no ip6 table, no IPv6 key on the TAP, every IPv4 rule kept", async () => {
    const { asked, nft, tap } = await bootAndAllocate(false);
    expect(asked).toHaveLength(1);
    expect(nft).not.toContain("ip6");
    expect(nft).toContain("table ip appstrate_fc {");
    expect(tap.some((c) => c.includes("ipv6"))).toBe(false);
    expect(tap).toContain("sysctl -qw net.ipv4.conf.all.rp_filter=1");
  });

  it("with a stack, a refused IPv6 setting still fails the start", async () => {
    const { exec } = fakeExec((cmd) =>
      cmd.join(" ").includes("disable_ipv6") ? new Error("no such key") : defaultRespond(cmd),
    );
    const orch = readyOrchestrator(exec, { hostHasIpv6: async () => true });
    const setupHostFirewall = Reflect.get(orch, "setupHostFirewall") as (
      this: unknown,
      env: unknown,
    ) => Promise<void>;
    await setupHostFirewall.call(orch, getFirecrackerEnv());
    await expect(allocateSandbox(orch, "run_v6_refused")).rejects.toThrow("no such key");
    expect(vmsOf(orch).size).toBe(0);
  });
});

describe("TAP index accounting on teardown", () => {
  it("keeps the index reserved when the TAP delete fails (poisoned device)", async () => {
    const { exec } = fakeExec((cmd) => {
      if (cmd.join(" ").startsWith("ip link del")) return new Error("busy");
      return defaultRespond(cmd);
    });
    const orch = readyOrchestrator(exec);
    // Retry backoff shrunk from the production 200ms base.
    Reflect.set(orch, "cleanupRetryBaseMs", 1);

    await allocateSandbox(orch, "run_1");
    await orch.stopSandbox("run_1");

    // afc1 still exists on the host — its index must stay reserved so no
    // future sandbox collides with the lingering device.
    expect(reservedIndexes(orch).has(1)).toBe(true);
  });

  it("releases the index after a successful delete", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);

    await allocateSandbox(orch, "run_1");
    expect(reservedIndexes(orch).has(1)).toBe(true);
    await orch.stopSandbox("run_1");
    expect(reservedIndexes(orch).size).toBe(0);
  });
});

describe("sandbox id charset guard", () => {
  it("rejects an id that reaches outside the safe filesystem charset", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    // Dots are rejected too (SANDBOX_ID_RE admits no `.` — kills `..` traversal).
    for (const bad of ["../escape", "a/b", "run 1", "run\0x", "run.1"]) {
      await expect(orch.startSandbox(minimalStartSpec(bad))).rejects.toThrow(/Invalid sandbox id/);
    }
    // Nothing was allocated for the rejected ids.
    expect(reservedIndexes(orch).size).toBe(0);
    expect(vmsOf(orch).size).toBe(0);
  });
});

describe("admission control (FIRECRACKER_MAX_CONCURRENT_VMS)", () => {
  it("refuses a new sandbox once the cap is reached", async () => {
    process.env.FIRECRACKER_MAX_CONCURRENT_VMS = "1";
    _resetCacheForTesting();
    try {
      const { exec } = fakeExec();
      const orch = readyOrchestrator(exec);
      await allocateSandbox(orch, "run_1");
      await expect(allocateSandbox(orch, "run_2")).rejects.toThrow(/at capacity/);
      // Freeing the slot admits the next sandbox.
      await orch.stopSandbox("run_1");
      await expect(allocateSandbox(orch, "run_2")).resolves.toBeDefined();
    } finally {
      delete process.env.FIRECRACKER_MAX_CONCURRENT_VMS;
      _resetCacheForTesting();
    }
  });

  it("admits at most `maxVms` under concurrent starts (slot reserved before the awaits)", async () => {
    process.env.FIRECRACKER_MAX_CONCURRENT_VMS = "1";
    _resetCacheForTesting();
    try {
      const { exec } = fakeExec();
      const orch = readyOrchestrator(exec);
      // Both fire before either lands in `vms`. A plain `vms.size` gate
      // would let both through (TOCTOU); the synchronous reservation caps
      // it at one admission, one rejection.
      const results = await Promise.allSettled([
        allocateSandbox(orch, "run_a"),
        allocateSandbox(orch, "run_b"),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        message: expect.stringMatching(/at capacity/),
      });
      // Exactly one live VM, one reserved index — no overcommit leaked.
      expect(reservedIndexes(orch).size).toBe(1);
    } finally {
      delete process.env.FIRECRACKER_MAX_CONCURRENT_VMS;
      _resetCacheForTesting();
    }
  });
});

describe("pre-spawn state persistence", () => {
  it("records the api socket path before the VMM spawns (orphan-sweep anchor)", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    await allocateSandbox(orch, "run_pre");
    const state = JSON.parse(
      await Bun.file(join(dataDir, "run_pre", "state.json")).text(),
    ) as Record<string, unknown>;
    // The socket path is on disk pre-spawn; the pid is not (added once the
    // VMM spawned) — this is exactly the window the /proc fallback covers.
    expect(state.runId).toBe("run_pre");
    expect(typeof state.apiSocketPath).toBe("string");
    expect(String(state.apiSocketPath)).toContain("afc-");
    expect(state.pid).toBeUndefined();
  });
});

describe("cleanupOrphans PID-reuse guard", () => {
  it("does not kill a recorded pid that is not this run's firecracker VMM", async () => {
    // This test process's own pid is alive but is a bun process, not a
    // firecracker VMM — the identity check must refuse to kill it. (On
    // hosts without /proc the check also refuses: fail-closed.)
    const runDir = join(dataDir, "run_stale");
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, "state.json"),
      JSON.stringify({
        runId: "run_stale",
        tapDevice: "afc7",
        pid: process.pid,
        apiSocketPath: "/tmp/afc-nonexistent.sock",
      }),
    );

    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);
    const report = await orch.cleanupOrphans();

    expect(report.vmms).toBe(0); // no kill issued
    expect(report.sandboxes).toBe(1); // dir still reclaimed
    // The TAP device is still reclaimed regardless of the pid decision.
    expect(calls.map((c) => c.cmd.join(" "))).toContain("ip link del afc7");
    expect(await Bun.file(join(runDir, "state.json")).exists()).toBe(false);
  });

  it("skips dead pids without counting them as reclaimed VMMs", async () => {
    const runDir = join(dataDir, "run_dead");
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, "state.json"),
      JSON.stringify({ runId: "run_dead", tapDevice: "afc8", pid: 999_999_999 }),
    );

    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const report = await orch.cleanupOrphans();
    expect(report.vmms).toBe(0);
    expect(report.sandboxes).toBe(1);
  });

  it("leaves the host-lock pidfile alone (only run DIRECTORIES are swept)", async () => {
    const lockPath = join(dataDir, "orchestrator.pid");
    await writeFile(lockPath, String(process.pid));

    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const report = await orch.cleanupOrphans();

    expect(report.sandboxes).toBe(0);
    expect(await Bun.file(lockPath).exists()).toBe(true);
  });
});

describe("orphan sweep containment (corrupted state.json)", () => {
  it("ignores a chrootPath outside the jail base as a jailed-VMM kill key", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const killed: number[] = [];
    Reflect.set(orch, "listProcPids", async () => [4242]);
    Reflect.set(orch, "pidLooksLikeVmmBinary", async () => true);
    Reflect.set(orch, "procRoot", async () => "/"); // the scanned VMM is rooted at /
    Reflect.set(orch, "procJailArgvId", async () => "otherjail");
    Reflect.set(orch, "killPid", (pid: number) => {
      killed.push(pid);
      return true;
    });
    const sweepJailedVmm = Reflect.get(orch, "sweepJailedVmm") as (
      this: FirecrackerOrchestrator,
      s: unknown,
    ) => Promise<number>;

    // chrootPath "/" resolves OUTSIDE the jail base — it must not become a
    // match key (procRoot="/" would otherwise reap every unjailed process).
    // jailId also mismatches, so nothing is killed.
    const outside = await sweepJailedVmm.call(orch, {
      runId: "run_evil",
      jailId: "jailZ",
      chrootPath: "/",
    });
    expect(outside).toBe(0);
    expect(killed).toEqual([]);

    // A chrootPath UNDER the jail base that equals the VMM's root DOES match —
    // containment narrows, it does not disable the sweep.
    const inBase = join(jailChrootBase(dataDir), "run_ok", "root");
    Reflect.set(orch, "procRoot", async () => inBase);
    const contained = await sweepJailedVmm.call(orch, {
      runId: "run_ok",
      jailId: "jailZ",
      chrootPath: inBase,
    });
    expect(contained).toBe(1);
    expect(killed).toEqual([4242]);
  });
});

describe("shutdown", () => {
  it("tears down per-sandbox resources BEFORE removing the host firewall", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);
    await allocateSandbox(orch, "run_1");

    await orch.shutdown();

    const joined = calls.map((c) => c.cmd.join(" "));
    const tapDelete = joined.indexOf("ip link del afc1");
    const nftDelete = joined.indexOf("nft delete table ip appstrate_fc");
    expect(tapDelete).toBeGreaterThan(-1);
    expect(nftDelete).toBeGreaterThan(tapDelete);
    // The iptables FORWARD accepts are removed too (probe then delete).
    expect(joined).toContain("iptables -C FORWARD -i afc+ -j ACCEPT");
    // The run dir is gone.
    expect(await Bun.file(join(dataDir, "run_1", "state.json")).exists()).toBe(false);
  });
});

describe("the workspace handed to the guest's sidecar", () => {
  it("is the guest's own directory, and absent for a run without one", () => {
    const orch = readyOrchestrator(fakeExec().exec);
    const build = Reflect.get(orch, "buildSidecarEnv") as (
      this: FirecrackerOrchestrator,
      spec: unknown,
    ) => Record<string, string>;
    const env = build.call(orch, { ...minimalStartSpec("run_1"), workspace: true });
    expect(JSON.parse(env.SIDECAR_WORKSPACE_JSON!)).toEqual({ kind: "local", root: "/workspace" });
    const without = build.call(orch, minimalStartSpec("run_1"));
    expect(without.SIDECAR_WORKSPACE_JSON).toBeUndefined();
  });
});

describe("remote platform URL override (deps.platformApiUrl)", () => {
  const REMOTE_URL = "http://172.17.0.1:3000";

  /** The sidecar env the engine builds for a start spec (private seam). */
  function sidecarEnvOf(orch: FirecrackerOrchestrator): Record<string, string> {
    const build = Reflect.get(orch, "buildSidecarEnv") as (
      this: FirecrackerOrchestrator,
      spec: unknown,
    ) => Record<string, string>;
    return build.call(orch, minimalStartSpec("run_1"));
  }

  it("hands the sidecar the override verbatim (no alias/PORT computation)", () => {
    const { exec } = fakeExec();
    const orch = new FirecrackerOrchestrator({ hostExec: exec, platformApiUrl: REMOTE_URL });
    expect(sidecarEnvOf(orch).PLATFORM_API_URL).toBe(REMOTE_URL);
  });

  it("keeps the lo-alias URL when no platformApiUrl is set (dev smoke-harness topology)", () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    // Default FIRECRACKER_SUBNET_CIDR (10.231.0.0/16) → alias 10.231.255.1;
    // port comes from the platform env, not from any override machinery.
    expect(sidecarEnvOf(orch).PLATFORM_API_URL).toMatch(/^http:\/\/10\.231\.255\.1:\d+$/);
  });

  it("defaults the port from the scheme (80 http / 443 https)", () => {
    const { exec } = fakeExec();
    const http = new FirecrackerOrchestrator({ hostExec: exec, platformApiUrl: "http://10.0.0.9" });
    expect(Reflect.get(http, "platformForward")).toEqual({ ip: "10.0.0.9", port: 80 });
    const https = new FirecrackerOrchestrator({
      hostExec: exec,
      platformApiUrl: "https://10.0.0.9",
    });
    expect(Reflect.get(https, "platformForward")).toEqual({ ip: "10.0.0.9", port: 443 });
  });

  it("rejects hostname URLs at construction — guests have no DNS resolver", () => {
    const { exec } = fakeExec();
    expect(
      () => new FirecrackerOrchestrator({ hostExec: exec, platformApiUrl: "http://myhost:3000" }),
    ).toThrow(/IPv4 literal.*no DNS resolver/s);
  });

  it("rejects out-of-range octets and unparseable URLs", () => {
    const { exec } = fakeExec();
    // The WHATWG parser rejects malformed numeric hosts outright — they
    // land in the "not a valid URL" bucket, same actionable hint.
    expect(
      () => new FirecrackerOrchestrator({ hostExec: exec, platformApiUrl: "http://999.0.0.1" }),
    ).toThrow(/not a valid URL.*http\(s\):\/\/<IPv4>\[:port\]/s);
    expect(
      () => new FirecrackerOrchestrator({ hostExec: exec, platformApiUrl: "not a url" }),
    ).toThrow(/not a valid URL.*http\(s\):\/\/<IPv4>\[:port\]/s);
  });

  it("rejects non-http(s) schemes with an actionable message", () => {
    const { exec } = fakeExec();
    expect(
      () => new FirecrackerOrchestrator({ hostExec: exec, platformApiUrl: "ftp://10.0.0.1:21" }),
    ).toThrow(/must use http or https/);
  });
});

describe("boot-window stop latch", () => {
  // A sandbox allocated but not yet booted has a VmRecord with `proc: null`.
  // A stop landing in that window must latch `stopping` so boot's post-spawn
  // recheck refuses the just-spawned VMM.

  it("stopSandbox latches stopping on a proc-less record and releases it", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const vm = await allocateSandbox<VmRecordView>(orch, "run_boot");

    await orch.stopSandbox("run_boot");

    expect(vm.stopping).toBe(true);
    expect(vmsOf(orch).has("run_boot")).toBe(false);
    expect(reservedIndexes(orch).size).toBe(0);
  });
});

describe("exit reaper (periodic pass)", () => {
  type ReapExitedVms = (
    this: FirecrackerOrchestrator,
    now: number,
    graceMs: number,
  ) => Promise<number>;

  it("reaps only records whose VMM exited past the grace", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    await allocateSandbox(orch, "run_stale");
    await allocateSandbox(orch, "run_fresh");
    // A VMM that exited 6 min ago and was never claimed by any platform —
    // vs a live sandbox (exitedAt undefined) the reaper must not touch.
    const stale = vmsOf(orch).get("run_stale");
    expect(stale).toBeDefined();
    if (stale) stale.exitedAt = Date.now() - 6 * 60_000;

    const reapExitedVms = Reflect.get(orch, "reapExitedVms") as ReapExitedVms;
    const reaped = await reapExitedVms.call(orch, Date.now(), 5 * 60_000);

    expect(reaped).toBe(1);
    expect(vmsOf(orch).has("run_stale")).toBe(false);
    expect(vmsOf(orch).has("run_fresh")).toBe(true);
    // The stale sandbox's run dir was reclaimed with the record.
    expect(await Bun.file(join(dataDir, "run_stale", "state.json")).exists()).toBe(false);
  });

  it("leaves a recently-exited record alone (the platform may still claim it)", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    await allocateSandbox(orch, "run_recent");
    const recent = vmsOf(orch).get("run_recent");
    expect(recent).toBeDefined();
    if (recent) recent.exitedAt = Date.now() - 10_000;

    const reapExitedVms = Reflect.get(orch, "reapExitedVms") as ReapExitedVms;
    expect(await reapExitedVms.call(orch, Date.now(), 5 * 60_000)).toBe(0);
    expect(vmsOf(orch).has("run_recent")).toBe(true);
  });
});

describe("start spec wire schema", () => {
  const base = {
    id: "run_1",
    sidecar: { runToken: "t" },
    workspace: false,
    resources: { memoryBytes: 1024, nanoCpus: 1_000_000_000 },
  };

  it("accepts a positive integer lifetime ceiling", () => {
    expect(startSandboxBodySchema.safeParse({ ...base, maxLifetimeSeconds: 3600 }).success).toBe(
      true,
    );
  });

  it("rejects zero, negative, fractional and absent ceilings", () => {
    for (const bad of [0, -1, 1.5]) {
      expect(startSandboxBodySchema.safeParse({ ...base, maxLifetimeSeconds: bad }).success).toBe(
        false,
      );
    }
    expect(startSandboxBodySchema.safeParse(base).success).toBe(false);
  });
});

describe("jailer-mode sandbox (FIRECRACKER_JAILER=on)", () => {
  // A SHORT root (mkdtemp under /tmp, not os.tmpdir()): the in-chroot API
  // socket host path is guarded against the AF_UNIX sun_path cap, and
  // macOS per-user tmpdirs (/var/folders/…) are long enough to trip it.
  let jailTestRoot: string;

  beforeEach(async () => {
    jailTestRoot = await mkdtemp("/tmp/fcj-");
    process.env.FIRECRACKER_DATA_DIR = join(jailTestRoot, "runs");
    process.env.FIRECRACKER_JAILER = "on";
    _resetCacheForTesting();
  });

  afterEach(async () => {
    await rm(jailTestRoot, { recursive: true, force: true });
  });

  it("persists the jail identity + in-chroot socket path, and owns the TAP by the jail uid", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);
    await allocateSandbox(orch, "run_1");

    const state = JSON.parse(
      await Bun.file(join(jailTestRoot, "runs", "run_1", "state.json")).text(),
    ) as Record<string, unknown>;
    // jailId = short id digest + the sandbox's subnet index (jailer charset,
    // AF_UNIX socket-path budget, collision-proofing).
    const jailId = deriveJailId("run_1", 1);
    expect(state.jailId).toBe(jailId);
    expect(state.jailUid).toBe(200_001); // FIRECRACKER_JAIL_UID_BASE default + index 1
    const expectedRoot = join(jailTestRoot, "jail", "firecracker", jailId, "root");
    expect(state.chrootPath).toBe(expectedRoot);
    expect(state.apiSocketPath).toBe(join(expectedRoot, "run", "firecracker.socket"));
    // The unprivileged jailed VMM can only TUNSETIFF a TAP born as its own.
    expect(calls[0]?.stdin).toContain("tuntap add dev afc1 mode tap user 200001\n");
  });

  it("rejects a data dir whose jail socket path exceeds the AF_UNIX cap — fully rolled back", async () => {
    process.env.FIRECRACKER_DATA_DIR = join(jailTestRoot, "a".repeat(80), "runs");
    _resetCacheForTesting();
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);

    await expect(allocateSandbox(orch, "run_1")).rejects.toThrow(/AF_UNIX/);

    // Index released, and the guard fired BEFORE any TAP was created.
    expect(reservedIndexes(orch).size).toBe(0);
    expect(calls.some((c) => c.cmd.join(" ") === "ip -batch -")).toBe(false);
  });

  it("removes the whole jail tree on stop", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    await allocateSandbox(orch, "run_1");

    // Simulate the chroot a spawn would have populated.
    const jailDir = join(jailTestRoot, "jail", "firecracker", deriveJailId("run_1", 1));
    await mkdir(join(jailDir, "root", "run"), { recursive: true });
    await writeFile(join(jailDir, "root", "vmconfig.json"), "{}");

    await orch.stopSandbox("run_1");
    expect(await Bun.file(join(jailDir, "root", "vmconfig.json")).exists()).toBe(false);
    expect(await Bun.file(join(jailTestRoot, "runs", "run_1", "state.json")).exists()).toBe(false);
  });
});

describe("cleanupOrphans jail residue reclamation", () => {
  it("reclaims a jailed orphan's chroot tree recorded in state.json", async () => {
    // Isolated layout: runs + jail nested under one temp root so the
    // base sweep never touches a shared tmpdir.
    const root = await mkdtemp(join(tmpdir(), "fc-jail-sweep-"));
    process.env.FIRECRACKER_DATA_DIR = join(root, "runs");
    _resetCacheForTesting();
    try {
      const chrootPath = join(root, "jail", "firecracker", "run-jail-1", "root");
      await mkdir(join(chrootPath, "run"), { recursive: true });
      await writeFile(join(chrootPath, "config.img"), "secret");
      const runDir = join(root, "runs", "run_jail");
      await mkdir(runDir, { recursive: true });
      await writeFile(
        runDir + "/state.json",
        JSON.stringify({
          runId: "run_jail",
          tapDevice: "afc12",
          apiSocketPath: join(chrootPath, "run", "firecracker.socket"),
          jailId: "run-jail-1",
          jailUid: 64_001,
          chrootPath,
        }),
      );

      const { exec, calls } = fakeExec();
      const orch = readyOrchestrator(exec);
      const report = await orch.cleanupOrphans();

      // No live VMM to kill (fail-closed on hosts without /proc), but the
      // run dir, TAP and the whole jail tree are reclaimed.
      expect(report.sandboxes).toBe(1);
      expect(calls.map((c) => c.cmd.join(" "))).toContain("ip link del afc12");
      expect(await Bun.file(join(chrootPath, "config.img")).exists()).toBe(false);
      expect(await Bun.file(runDir + "/state.json").exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reclaims state-less jail dirs left under the chroot base (crash before state write)", async () => {
    const root = await mkdtemp(join(tmpdir(), "fc-jail-base-"));
    process.env.FIRECRACKER_DATA_DIR = join(root, "runs");
    _resetCacheForTesting();
    try {
      await mkdir(join(root, "runs"), { recursive: true });
      const strayJail = join(root, "jail", "firecracker", "stray-7", "root");
      await mkdir(strayJail, { recursive: true });
      await writeFile(join(strayJail, "vmlinux"), "x");

      const { exec } = fakeExec();
      const orch = readyOrchestrator(exec);
      await orch.cleanupOrphans();

      expect(await Bun.file(join(strayJail, "vmlinux")).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("MMDS credential broker (FIRECRACKER_CREDENTIAL_BROKER)", () => {
  const ORIGINAL_BROKER = process.env.FIRECRACKER_CREDENTIAL_BROKER;

  afterEach(() => {
    if (ORIGINAL_BROKER === undefined) delete process.env.FIRECRACKER_CREDENTIAL_BROKER;
    else process.env.FIRECRACKER_CREDENTIAL_BROKER = ORIGINAL_BROKER;
    _resetCacheForTesting();
  });

  /** Minimal BunProcess stand-in: no streams (drainStream no-ops), already exited. */
  function fakeVmmProc(): unknown {
    return {
      pid: 4321,
      stderr: null,
      stdout: null,
      exited: Promise.resolve(0),
      exitCode: 0,
      kill() {},
    };
  }

  /** A VMM stand-in that keeps running until it is killed. */
  function runningVmmProc(): { proc: unknown; kills: string[] } {
    const kills: string[] = [];
    let done = false;
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      exit = resolve;
    });
    const proc = {
      pid: 4322,
      stderr: null,
      stdout: null,
      exited,
      exitCode: null,
      // Like a real process: a signal to one that already exited does nothing.
      kill(signal: string) {
        if (done) return;
        done = true;
        kills.push(signal);
        exit(137);
      },
    };
    return { proc, kills };
  }

  /**
   * Drive an orchestrator to `startSandbox` with the KVM-touching seams
   * stubbed: `spawnVmm` (no real VMM), `buildConfigDrive` (no mkfs.ext4 on
   * macOS CI), `startConsoleWatch` (no leaked timer). The MMDS PUT stays
   * live so the broker contract is what is exercised.
   */
  function primeToStart(
    id: string,
    mmdsPut: (socketPath: string, payload: unknown) => Promise<void>,
    deps: Omit<FirecrackerOrchestratorDeps, "hostExec" | "mmdsPut"> = {},
  ): {
    orch: FirecrackerOrchestrator;
    start: () => Promise<void>;
    guestConfigs: GuestConfig[];
  } {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec, {
      mmdsPut: mmdsPut as FirecrackerOrchestratorDeps["mmdsPut"],
      ...deps,
    });
    const guestConfigs: GuestConfig[] = [];
    Reflect.set(orch, "spawnVmm", async () => fakeVmmProc());
    Reflect.set(orch, "buildConfigDrive", async (_dir: string, _img: string, cfg: GuestConfig) => {
      guestConfigs.push(cfg);
    });
    Reflect.set(orch, "startConsoleWatch", () => {});
    return {
      orch,
      start: () =>
        orch.startSandbox({
          ...minimalStartSpec(id),
          sidecar: { runToken: "broker-run-token" } as never,
        }),
      guestConfigs,
    };
  }

  it("PUTs the secret payload exactly once on the happy path (default broker)", async () => {
    delete process.env.FIRECRACKER_CREDENTIAL_BROKER; // default = mmds
    _resetCacheForTesting();
    const calls: Array<{ socketPath: string; payload: unknown }> = [];
    const { orch, start, guestConfigs } = primeToStart(
      "run_mmds_ok",
      async (socketPath, payload) => {
        // Deep-copy: the orchestrator scrubs the payload in place after the
        // PUT, so a live reference would read back as blanked values.
        calls.push({ socketPath, payload: JSON.parse(JSON.stringify(payload)) });
      },
    );
    const running = runningVmmProc();
    Reflect.set(orch, "spawnVmm", async () => running.proc);
    await start();

    expect(calls).toHaveLength(1);
    const payload = calls[0]?.payload as { sidecar_env: Record<string, string> };
    // The run token was brokered via MMDS, not left on the drive.
    expect(payload.sidecar_env.RUN_TOKEN).toBe("broker-run-token");
    expect(guestConfigs).toHaveLength(1);
    expect(guestConfigs[0]?.credentials.source).toBe("mmds");
    expect(guestConfigs[0]?.sidecar.env.RUN_TOKEN).toBeUndefined();
    // The VM is live (not destroyed) and its control origin is served.
    expect(vmsOfInternal(orch).size).toBe(1);
    expect(orch.controlUpstream("run_mmds_ok")?.origin ?? null).toMatch(
      /^http:\/\/\d+\.\d+\.\d+\.\d+:8080$/,
    );
    await orch.stopSandbox("run_mmds_ok");
    expect(running.kills).toEqual(["SIGKILL"]);
    expect(orch.controlUpstream("run_mmds_ok")?.origin ?? null).toBeNull();
  });

  it("destroys the VM and fails the start when the MMDS PUT never succeeds", async () => {
    delete process.env.FIRECRACKER_CREDENTIAL_BROKER;
    _resetCacheForTesting();
    let attempts = 0;
    const { orch, start } = primeToStart("run_mmds_fail", async () => {
      attempts++;
      throw new Error("socket refused");
    });
    await expect(start()).rejects.toThrow(/MMDS credential injection failed/);
    // Retried (5 attempts) then gave up.
    expect(attempts).toBe(5);
    // Fail-closed: the VM was torn down, not left booted without credentials.
    expect(vmsOfInternal(orch).size).toBe(0);
    expect(reservedIndexes(orch).size).toBe(0);
    await orch.shutdown();
  });

  it("never PUTs in config-drive mode (secrets ride the drive)", async () => {
    process.env.FIRECRACKER_CREDENTIAL_BROKER = "config-drive";
    _resetCacheForTesting();
    let called = 0;
    const { orch, start, guestConfigs } = primeToStart("run_drive", async () => {
      called++;
    });
    await start();
    expect(called).toBe(0);
    expect(guestConfigs[0]?.credentials.source).toBe("inline");
    expect(guestConfigs[0]?.sidecar.env.RUN_TOKEN).toBe("broker-run-token");
    await orch.shutdown();
  });

  it("kills a sandbox nobody stopped at its lifetime, cutting its control streams, and reaps it", async () => {
    process.env.FIRECRACKER_CREDENTIAL_BROKER = "config-drive";
    _resetCacheForTesting();
    const { orch } = primeToStart("run_lifetime", async () => {});
    const running = runningVmmProc();
    Reflect.set(orch, "spawnVmm", async () => running.proc);
    await orch.startSandbox({
      ...minimalStartSpec("run_lifetime"),
      sidecar: { runToken: "broker-run-token" } as never,
      maxLifetimeSeconds: 1,
    });
    const streams = orch.controlUpstream("run_lifetime")?.signal;
    expect(streams?.aborted).toBe(false);

    await Bun.sleep(1_300);
    expect(running.kills).toEqual(["SIGKILL"]);
    expect(streams?.aborted).toBe(true);
    expect(orch.controlUpstream("run_lifetime")?.origin ?? null).toBeNull();
    expect(await orch.reapExited()).toBe(1);
    expect(vmsOfInternal(orch).size).toBe(0);
    expect(reservedIndexes(orch).size).toBe(0);
    await orch.shutdown();
  });

  /** A VMM stand-in that a kill never ends: only what the engine does itself acts. */
  function stubbornVmmProc(): { proc: unknown; kills: string[] } {
    const kills: string[] = [];
    const proc = {
      pid: 4323,
      stderr: null,
      stdout: null,
      exited: new Promise<number>(() => {}),
      exitCode: null,
      kill(signal: string) {
        kills.push(signal);
      },
    };
    return { proc, kills };
  }

  /**
   * A started sandbox, with its record. `stubborn`: its VMM never exits,
   * so the exit watcher never runs and the reap wait is cut short.
   */
  async function startedSandbox(id: string, maxLifetimeSeconds = 600, stubborn = false) {
    process.env.FIRECRACKER_CREDENTIAL_BROKER = "config-drive";
    _resetCacheForTesting();
    const { orch } = primeToStart(id, async () => {});
    const running = stubborn ? stubbornVmmProc() : runningVmmProc();
    if (stubborn) Reflect.set(orch, "vmmReapTimeoutMs", 20);
    Reflect.set(orch, "spawnVmm", async () => running.proc);
    await orch.startSandbox({
      ...minimalStartSpec(id),
      sidecar: { runToken: "broker-run-token" } as never,
      maxLifetimeSeconds,
    });
    const vm = vmsOfInternal<{ consolePath: string; runDir: string }>(orch).get(id);
    if (!vm) throw new Error(`no record for ${id}`);
    const streams = orch.controlUpstream(id)?.signal;
    if (!streams) throw new Error(`no control upstream for ${id}`);
    return { orch, running, vm, streams };
  }

  /** Arm the real console watchdog on a record, polling every `intervalMs`. */
  function watchConsole(orch: FirecrackerOrchestrator, vm: unknown, maxBytes: number) {
    Reflect.set(orch, "consoleWatchIntervalMs", 10);
    const watch = Reflect.get(FirecrackerOrchestrator.prototype, "startConsoleWatch") as (
      this: FirecrackerOrchestrator,
      vm: unknown,
      maxBytes: number,
    ) => void;
    watch.call(orch, vm, maxBytes);
  }

  it("cuts a sandbox's control streams when its console runs away, before the VMM is gone", async () => {
    const { orch, running, vm, streams } = await startedSandbox("run_console_cap", 600, true);
    await mkdir(dirname(vm.consolePath), { recursive: true });
    await writeFile(vm.consolePath, "x".repeat(100));
    const cut = new Promise((resolve) => streams.addEventListener("abort", resolve));
    watchConsole(orch, vm, 10);
    await cut;
    await Bun.sleep(100);
    expect(running.kills).toEqual(["SIGKILL"]);
    expect(streams.aborted).toBe(true);
    await orch.stopSandbox("run_console_cap");
    await orch.shutdown();
  });

  /**
   * Parks every watchdog pass on its `stat` of a console past the cap, until
   * `release()`, which returns once the parked passes have run to their end.
   */
  function holdConsoleStat(consolePath: string) {
    const { stat } = fsPromises;
    const gate = Promise.withResolvers<void>();
    const overlap = Promise.withResolvers<void>();
    let parked = 0;
    const spy = spyOn(fsPromises, "stat").mockImplementation((async (path: string) => {
      if (path !== consolePath) return stat(path);
      if (++parked === 2) overlap.resolve();
      await gate.promise;
      return { size: 100 };
    }) as never);
    return {
      /** Settles once two passes are parked. */
      overlap: overlap.promise,
      async release() {
        gate.resolve();
        await Bun.sleep(0);
      },
      [Symbol.dispose]: () => spy.mockRestore(),
    };
  }

  it("kills a runaway console's VMM once when two watchdog passes overlap", async () => {
    const { orch, running, vm } = await startedSandbox("run_console_overlap", 600, true);
    using held = holdConsoleStat(vm.consolePath);
    watchConsole(orch, vm, 10);
    await held.overlap;
    expect(running.kills).toEqual([]);
    await held.release();
    expect(running.kills).toEqual(["SIGKILL"]);
    await orch.stopSandbox("run_console_overlap");
    await orch.shutdown();
  });

  it("ignores a watchdog pass that ends after the teardown disarmed the watch", async () => {
    const { orch, running, vm } = await startedSandbox("run_console_late", 600, true);
    using held = holdConsoleStat(vm.consolePath);
    watchConsole(orch, vm, 10);
    await held.overlap;
    await orch.stopSandbox("run_console_late");
    expect(running.kills).toEqual(["SIGKILL"]); // The teardown's own.
    await held.release();
    expect(running.kills).toEqual(["SIGKILL"]);
    await orch.shutdown();
  });

  it("cuts a sandbox's control streams when its VMM exits on its own", async () => {
    const { orch, running, streams } = await startedSandbox("run_vmm_exit");
    expect(streams.aborted).toBe(false);
    // The guest powered off: the VMM process ends without anyone stopping it.
    (running.proc as { kill(signal: string): void }).kill("EXIT");
    await Bun.sleep(0);
    expect(streams.aborted).toBe(true);
    await orch.shutdown();
  });

  it("disarms the lifetime timer and the console watchdog at teardown", async () => {
    // A VMM the kill does not end: the teardown alone must disarm both.
    const { orch, vm } = await startedSandbox("run_disarm", 1, true);
    watchConsole(orch, vm, 10);
    await orch.stopSandbox("run_disarm");
    let kills = 0;
    Reflect.set(orch, "killVm", async () => {
      kills++;
      return true;
    });
    // A runaway console at the same path, and the lifetime past: neither
    // armed watcher may act on the torn-down sandbox.
    await mkdir(dirname(vm.consolePath), { recursive: true });
    await writeFile(vm.consolePath, "x".repeat(100));
    await Bun.sleep(1_300);
    expect(kills).toBe(0);
    await rm(vm.runDir, { recursive: true, force: true });
    await orch.shutdown();
  });

  it("refuses every start once the engine is shutting down, touching nothing on the host", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);
    await orch.shutdown();
    const before = calls.length;
    await expect(
      orch.startSandbox({
        ...minimalStartSpec("run_after_shutdown"),
        sidecar: { runToken: "broker-run-token" } as never,
      }),
    ).rejects.toThrow(/shutting down/);
    expect(calls.length).toBe(before);
    expect(await orch.listSandboxes()).toEqual([]);
  });

  it("refuses a second start of an id whose start is still allocating, without touching the host", async () => {
    process.env.FIRECRACKER_CREDENTIAL_BROKER = "config-drive";
    _resetCacheForTesting();
    const { exec, calls } = fakeExec();
    const tap = hold();
    let tapHeld = false;
    const orch = readyOrchestrator({
      async run(cmd, opts) {
        if (!tapHeld && cmd[0] === "ip" && cmd[1] === "-batch") {
          tapHeld = true;
          await tap.enter();
        }
        return exec.run(cmd, opts);
      },
    });
    Reflect.set(orch, "spawnVmm", async () => runningVmmProc().proc);
    Reflect.set(orch, "buildConfigDrive", async () => {});
    Reflect.set(orch, "startConsoleWatch", () => {});
    const spec = {
      ...minimalStartSpec("run_dup_in_alloc"),
      sidecar: { runToken: "broker-run-token" } as never,
    };
    const first = orch.startSandbox(spec);
    await tap.reached;
    const before = calls.length;
    await expect(orch.startSandbox(spec)).rejects.toBeInstanceOf(SandboxExistsError);
    expect(calls.length).toBe(before);
    // The refused duplicate leaves the first start registered: a stop or
    // a listing still finds it.
    expect(await orch.listSandboxes()).toEqual(["run_dup_in_alloc"]);
    tap.release();
    await first;
    expect(await orch.listSandboxes()).toEqual(["run_dup_in_alloc"]);
    await orch.stopSandbox("run_dup_in_alloc");
    await orch.shutdown();
  });

  /** A promise held open until `release()`, and one that resolves when the hold is reached. */
  function hold(): { reached: Promise<void>; enter: () => Promise<void>; release: () => void } {
    let release!: () => void;
    let reach!: () => void;
    const released = new Promise<void>((resolveHold) => {
      release = resolveHold;
    });
    const reached = new Promise<void>((resolveReached) => {
      reach = resolveReached;
    });
    return {
      reached,
      enter: () => {
        reach();
        return released;
      },
      release,
    };
  }

  it("a stop during the allocation waits for the start, which aborts: nothing runs or remains", async () => {
    process.env.FIRECRACKER_CREDENTIAL_BROKER = "config-drive";
    _resetCacheForTesting();
    const { exec } = fakeExec();
    const tap = hold();
    let tapHeld = false;
    const orch = readyOrchestrator({
      async run(cmd, opts) {
        if (!tapHeld && cmd[0] === "ip" && cmd[1] === "-batch") {
          tapHeld = true;
          await tap.enter();
        }
        return exec.run(cmd, opts);
      },
    });
    let spawned = 0;
    Reflect.set(orch, "spawnVmm", async () => {
      spawned++;
      return runningVmmProc().proc;
    });
    Reflect.set(orch, "buildConfigDrive", async () => {});
    Reflect.set(orch, "startConsoleWatch", () => {});
    const started = orch.startSandbox({
      ...minimalStartSpec("run_stop_in_alloc"),
      sidecar: { runToken: "broker-run-token" } as never,
    });
    const startOutcome = started.then(
      () => "started",
      (err: unknown) => String(err),
    );
    await tap.reached;
    // Listed while it allocates, before any record exists: the reconciler
    // may stop it, and that stop follows this test's rule.
    expect(await orch.listSandboxes()).toEqual(["run_stop_in_alloc"]);
    let stopDone = false;
    const stopped = orch.stopSandbox("run_stop_in_alloc").then(() => {
      stopDone = true;
    });
    await Bun.sleep(20);
    expect(stopDone).toBe(false);

    tap.release();
    await stopped;
    expect(await orch.listSandboxes()).toEqual([]);
    expect(await startOutcome).toMatch(/stopped while starting/);
    expect(spawned).toBe(0);
    expect(vmsOfInternal(orch).size).toBe(0);
    expect(reservedIndexes(orch).size).toBe(0);
    expect(await Bun.file(join(dataDir, "run_stop_in_alloc", "state.json")).exists()).toBe(false);
    await orch.shutdown();
  });

  it("a stop during the boot waits for it: what the boot builds after the stop is removed too", async () => {
    process.env.FIRECRACKER_CREDENTIAL_BROKER = "config-drive";
    _resetCacheForTesting();
    const { orch, start } = primeToStart("run_stop_mid_boot", async () => {});
    const drive = hold();
    const running = runningVmmProc();
    Reflect.set(orch, "spawnVmm", async () => running.proc);
    // The config image is written after the hold: a teardown that ran
    // beside the boot would have removed the run dir before it.
    Reflect.set(orch, "buildConfigDrive", async (dir: string) => {
      await drive.enter();
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "config.img"), "credentials");
    });
    const startOutcome = start().then(
      () => "started",
      (err: unknown) => String(err),
    );
    await drive.reached;
    // Booting: a start in flight and a record, listed once.
    expect(await orch.listSandboxes()).toEqual(["run_stop_mid_boot"]);
    let stopDone = false;
    const stopped = orch.stopSandbox("run_stop_mid_boot").then(() => {
      stopDone = true;
    });
    await Bun.sleep(20);
    expect(stopDone).toBe(false);

    drive.release();
    await stopped;
    expect(await orch.listSandboxes()).toEqual([]);
    expect(await startOutcome).toMatch(/stopped during boot/);
    expect(running.kills).toEqual(["SIGKILL"]);
    expect(vmsOfInternal(orch).size).toBe(0);
    expect(reservedIndexes(orch).size).toBe(0);
    expect(await Bun.file(join(dataDir, "run_stop_mid_boot", "config.img")).exists()).toBe(false);
    await orch.shutdown();
  });

  it("a shutdown during the allocation stops the start: nothing runs or remains", async () => {
    process.env.FIRECRACKER_CREDENTIAL_BROKER = "config-drive";
    _resetCacheForTesting();
    const { exec } = fakeExec();
    const tap = hold();
    let tapHeld = false;
    const orch = readyOrchestrator({
      async run(cmd, opts) {
        if (!tapHeld && cmd[0] === "ip" && cmd[1] === "-batch") {
          tapHeld = true;
          await tap.enter();
        }
        return exec.run(cmd, opts);
      },
    });
    let spawned = 0;
    Reflect.set(orch, "spawnVmm", async () => {
      spawned++;
      return runningVmmProc().proc;
    });
    Reflect.set(orch, "buildConfigDrive", async () => {});
    Reflect.set(orch, "startConsoleWatch", () => {});
    const startOutcome = orch
      .startSandbox({
        ...minimalStartSpec("run_shutdown_in_alloc"),
        sidecar: { runToken: "broker-run-token" } as never,
      })
      .then(
        () => "started",
        (err: unknown) => String(err),
      );
    await tap.reached;
    const shut = orch.shutdown();
    await Bun.sleep(20);
    tap.release();
    await shut;
    expect(await startOutcome).toMatch(/stopped while starting/);
    expect(spawned).toBe(0);
    expect(vmsOfInternal(orch).size).toBe(0);
    expect(reservedIndexes(orch).size).toBe(0);
    expect(await Bun.file(join(dataDir, "run_shutdown_in_alloc", "state.json")).exists()).toBe(
      false,
    );
  });

  it("a shutdown during the VMM spawn kills the VMM the spawn returns: nothing runs or remains", async () => {
    process.env.FIRECRACKER_CREDENTIAL_BROKER = "config-drive";
    _resetCacheForTesting();
    const { orch, start } = primeToStart("run_shutdown_in_spawn", async () => {});
    const spawn = hold();
    const running = runningVmmProc();
    Reflect.set(orch, "spawnVmm", async () => {
      await spawn.enter();
      return running.proc;
    });
    const startOutcome = start().then(
      () => "started",
      (err: unknown) => String(err),
    );
    await spawn.reached;
    const shut = orch.shutdown();
    await Bun.sleep(20);
    spawn.release();
    await shut;
    expect(await startOutcome).toMatch(/stopped during boot/);
    expect(running.kills).toEqual(["SIGKILL"]);
    expect(vmsOfInternal(orch).size).toBe(0);
    expect(reservedIndexes(orch).size).toBe(0);
    expect(await Bun.file(join(dataDir, "run_shutdown_in_spawn")).exists()).toBe(false);
  });

  it("a shutdown during the guest boot fails the start and tears it down: nothing runs or remains", async () => {
    const mmds = hold();
    const { orch, start } = primeToStart("run_shutdown_in_boot", async () => {
      await mmds.enter();
    });
    const running = runningVmmProc();
    Reflect.set(orch, "spawnVmm", async () => running.proc);
    let armed = 0;
    Reflect.set(orch, "startConsoleWatch", () => {
      armed++;
    });
    const startOutcome = start().then(
      () => "started",
      (err: unknown) => String(err),
    );
    await mmds.reached;
    const shut = orch.shutdown();
    await Bun.sleep(20);
    mmds.release();
    await shut;
    expect(await startOutcome).toMatch(/stopped during boot/);
    expect(armed).toBe(0);
    expect(running.kills).toEqual(["SIGKILL"]);
    expect(vmsOfInternal(orch).size).toBe(0);
    expect(reservedIndexes(orch).size).toBe(0);
    expect(await Bun.file(join(dataDir, "run_shutdown_in_boot")).exists()).toBe(false);
  });

  it("refuses a sandbox stopped while its VMM was spawning, and releases everything", async () => {
    process.env.FIRECRACKER_CREDENTIAL_BROKER = "config-drive";
    _resetCacheForTesting();
    let called = 0;
    const { orch, start } = primeToStart("run_stop_in_boot", async () => {
      called++;
    });
    // The stop lands while the VMM spawn is in flight: its teardown finds no
    // process yet, so the fresh VMM must still be killed.
    let stopped: Promise<void> | undefined;
    const running = runningVmmProc();
    Reflect.set(orch, "spawnVmm", async () => {
      stopped = orch.stopSandbox("run_stop_in_boot");
      return running.proc;
    });

    await expect(start()).rejects.toThrow(/stopped during boot/);
    await stopped;

    expect(running.kills).toEqual(["SIGKILL"]);
    expect(called).toBe(0);
    expect(vmsOfInternal(orch).size).toBe(0);
    expect(reservedIndexes(orch).size).toBe(0);
    await orch.shutdown();
  });
});
