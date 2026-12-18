// SPDX-License-Identifier: Apache-2.0

/**
 * Sandbox start/stop idempotency tests for the FirecrackerOrchestrator
 * (a replayed start used to be able to allocate a SECOND TAP + subnet index
 * for the same id, and a stop only tore down one — a captured/replayed
 * request became a resource leak + admission DoS).
 *
 * Contract pinned here:
 *   - one sandbox per id — a duplicate start (sequential replay OR a
 *     concurrent race) throws SandboxExistsError and allocates nothing;
 *   - a start that fails half-way leaves nothing behind;
 *   - stop frees the subnet index and the record exactly once — a second
 *     or concurrent stop is a safe no-op (no double TAP delete, which could
 *     kill a NEW sandbox that re-drew the same index), and a stop of an id
 *     that never started touches nothing;
 *   - transient TAP-delete failures (kernel still releasing the fd) are
 *     retried before the index is conservatively kept reserved;
 *   - `controlUpstream` answers only for a sandbox whose VMM runs, and
 *     `reapExited` destroys exactly the sandboxes whose VMM exited.
 *
 * Same no-KVM setup as firecracker-orchestrator.test.ts: host commands are
 * faked, the initialization gate is bypassed via Reflect, and host resources
 * are allocated through the engine's own `allocate` (no VMM is spawned).
 */

import { describe, it, expect } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { FirecrackerOrchestrator } from "../../orchestrator.ts";
import { SandboxExistsError } from "../../runner/protocol.ts";
import type { HostExec } from "../../host-net.ts";
import {
  fakeHostExec as fakeExec,
  defaultRespond,
  type RecordedCall,
} from "../helpers/fake-host-exec.ts";
import {
  allocateSandbox,
  installFirecrackerDataDir,
  minimalStartSpec,
  readyOrchestrator as readyOrch,
  reservedIndexes,
  vmCount,
  vmsOf,
} from "../helpers/orchestrator-fixture.ts";

function readyOrchestrator(exec: HostExec): FirecrackerOrchestrator {
  const orch = readyOrch(exec);
  // Teardown retry backoff shrunk from the production 200ms base — the
  // retry-path tests below exercise up to 3 attempts.
  Reflect.set(orch, "cleanupRetryBaseMs", 1);
  return orch;
}

/** TAP creations issued so far (one `ip -batch -` run per sandbox). */
function tapCreates(calls: RecordedCall[]): number {
  return calls.filter((c) => c.cmd.join(" ") === "ip -batch -").length;
}

/** TAP deletions issued so far for a device. */
function tapDeletes(calls: RecordedCall[], device: string): number {
  return calls.filter((c) => c.cmd.join(" ") === `ip link del ${device}`).length;
}

/** The private VmRecord fields the control-origin and reaper tests drive. */
interface TestVmRecord {
  subnet: { guestIp: string };
  proc: unknown;
  stopping: boolean;
  exitedAt?: number;
}

/** A VMM stand-in that is running and never exits. */
const runningProc = { pid: 1, exited: new Promise<number>(() => {}), kill() {} };

let dataDir: string;
installFirecrackerDataDir("fc-sandbox-test-", (d) => {
  dataDir = d;
});

describe("start replay guard", () => {
  it("rejects a sequential replay for the same id with exactly one allocation", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);

    await allocateSandbox(orch, "run_replay");

    // The replayed start must allocate NOTHING — not a TAP, not an index.
    await expect(allocateSandbox(orch, "run_replay")).rejects.toBeInstanceOf(SandboxExistsError);
    expect(tapCreates(calls)).toBe(1);
    expect(reservedIndexes(orch).size).toBe(1);
    expect(vmCount(orch)).toBe(1);
  });

  it("lets exactly one of two CONCURRENT duplicate starts through", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);

    // Check-then-act would let both pass (the record lands in `vms` only
    // after several awaits) — the in-flight set must make this atomic.
    const results = await Promise.allSettled([
      allocateSandbox(orch, "run_race"),
      allocateSandbox(orch, "run_race"),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(SandboxExistsError);
    expect(tapCreates(calls)).toBe(1);
    expect(reservedIndexes(orch).size).toBe(1);
    expect(vmCount(orch)).toBe(1);
  });

  it("allows the id again after its sandbox is stopped (fresh start, not a replay)", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);

    await allocateSandbox(orch, "run_again");
    await orch.stopSandbox("run_again");
    expect(reservedIndexes(orch).size).toBe(0);

    // Teardown complete — the guard must not poison the id forever.
    await allocateSandbox(orch, "run_again");
    expect(tapCreates(calls)).toBe(2);
    expect(reservedIndexes(orch).size).toBe(1);
  });
});

describe("startSandbox failing half-way", () => {
  it("leaves nothing behind: no record, no index, no run dir, one TAP created and deleted", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);
    // Allocation is real (run dir, subnet index, TAP, state file); the boot
    // that follows fails deterministically.
    Reflect.set(orch, "boot", async () => {
      throw new Error("boom");
    });

    await expect(orch.startSandbox(minimalStartSpec("run_halfway"))).rejects.toThrow("boom");

    expect(vmCount(orch)).toBe(0);
    expect(reservedIndexes(orch).size).toBe(0);
    await expect(stat(join(dataDir, "run_halfway"))).rejects.toThrow(/ENOENT/);
    expect(tapCreates(calls)).toBe(1);
    expect(tapDeletes(calls, "afc1")).toBe(1);

    // The id is free again.
    await allocateSandbox(orch, "run_halfway");
    expect(vmCount(orch)).toBe(1);
  });
});

describe("stopSandbox idempotency", () => {
  it("frees the subnet index and record; a second stop is a safe no-op", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);

    await allocateSandbox(orch, "run_rm");
    expect(reservedIndexes(orch).size).toBe(1);

    await orch.stopSandbox("run_rm");
    expect(reservedIndexes(orch).size).toBe(0);
    expect(vmCount(orch)).toBe(0);
    expect(tapDeletes(calls, "afc1")).toBe(1);

    // Second stop: resolves, deletes nothing again (a double `ip link del
    // afc1` could kill a NEW sandbox that re-drew index 1 from the allocator).
    await orch.stopSandbox("run_rm");
    expect(tapDeletes(calls, "afc1")).toBe(1);
    expect(reservedIndexes(orch).size).toBe(0);
  });

  it("two CONCURRENT stops share one teardown — zero double-free", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);

    await allocateSandbox(orch, "run_rmrace");
    await Promise.all([orch.stopSandbox("run_rmrace"), orch.stopSandbox("run_rmrace")]);

    expect(tapDeletes(calls, "afc1")).toBe(1);
    expect(reservedIndexes(orch).size).toBe(0);
    expect(vmCount(orch)).toBe(0);
  });

  it("is a no-op for an id that never started — no host command issued", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);

    await expect(orch.stopSandbox("never_started")).resolves.toBeUndefined();

    expect(calls).toHaveLength(0);
    expect(vmCount(orch)).toBe(0);
  });
});

describe("controlUpstream", () => {
  it("is null for an unknown id and for an allocated sandbox whose VMM never booted", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    expect(orch.controlUpstream("run_unknown")?.origin ?? null).toBeNull();

    await allocateSandbox(orch, "run_unbooted");
    expect(orch.controlUpstream("run_unbooted")?.origin ?? null).toBeNull();
  });

  it("is the guest's control origin while the VMM runs, and null once it exited or is stopping", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const vm = await allocateSandbox<TestVmRecord>(orch, "run_running");
    vm.proc = runningProc;

    expect(orch.controlUpstream("run_running")?.origin ?? null).toBe(
      `http://${vm.subnet.guestIp}:8080`,
    );
    expect(vm.subnet.guestIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

    vm.stopping = true;
    expect(orch.controlUpstream("run_running")?.origin ?? null).toBeNull();
    vm.stopping = false;
    expect(orch.controlUpstream("run_running")?.origin ?? null).toBe(
      `http://${vm.subnet.guestIp}:8080`,
    );

    vm.exitedAt = Date.now();
    expect(orch.controlUpstream("run_running")?.origin ?? null).toBeNull();
  });
});

describe("the sandbox's stream signal", () => {
  it("is aborted by its stop, which cuts every control stream open to it", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const vm = await allocateSandbox<TestVmRecord>(orch, "run_streams");
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolveExit) => {
      exit = resolveExit;
    });
    vm.proc = { pid: 1, exited, exitCode: null, kill: () => exit(137) };
    const signal = orch.controlUpstream("run_streams")?.signal;
    expect(signal?.aborted).toBe(false);
    await orch.stopSandbox("run_streams");
    expect(signal?.aborted).toBe(true);
  });
});

describe("reapExited", () => {
  it("destroys a sandbox whose VMM exited and leaves one that is running", async () => {
    const { exec, calls } = fakeExec();
    const orch = readyOrchestrator(exec);
    const exited = await allocateSandbox<TestVmRecord>(orch, "run_exited");
    const live = await allocateSandbox<TestVmRecord>(orch, "run_live");
    live.proc = runningProc;
    // Exited just now — `reapExited` has no age threshold (the platform's
    // orphan pass already knows the sandbox is finished).
    exited.exitedAt = Date.now();

    expect(await orch.reapExited()).toBe(1);

    expect(vmsOf(orch).has("run_exited")).toBe(false);
    expect(vmsOf(orch).has("run_live")).toBe(true);
    expect(tapDeletes(calls, "afc1")).toBe(1);
    expect(tapDeletes(calls, "afc2")).toBe(0);
    expect(reservedIndexes(orch).size).toBe(1);
    await expect(stat(join(dataDir, "run_exited"))).rejects.toThrow(/ENOENT/);
    expect((await stat(join(dataDir, "run_live"))).isDirectory()).toBe(true);
    expect(await orch.reapExited()).toBe(0);
  });
});

describe("teardown retry hardening", () => {
  it("retries a transiently failing TAP delete, then releases the index", async () => {
    // Kernel still releasing the just-killed VMM's TAP fd — the first two
    // deletes answer EBUSY, the third succeeds.
    let remainingFailures = 2;
    const { exec, calls } = fakeExec((cmd) => {
      if (cmd.join(" ") === "ip link del afc1" && remainingFailures > 0) {
        remainingFailures--;
        return new Error("RTNETLINK answers: Device or resource busy");
      }
      return defaultRespond(cmd);
    });
    const orch = readyOrchestrator(exec);

    await allocateSandbox(orch, "run_busy");
    await orch.stopSandbox("run_busy");

    expect(tapDeletes(calls, "afc1")).toBe(3);
    // The eventual successful delete released the index for reuse.
    expect(reservedIndexes(orch).size).toBe(0);
    expect(vmCount(orch)).toBe(0);
  });

  it("keeps the index reserved (never double-frees) when the delete keeps failing", async () => {
    const { exec, calls } = fakeExec((cmd) => {
      if (cmd.join(" ") === "ip link del afc1") {
        return new Error("RTNETLINK answers: Device or resource busy");
      }
      return defaultRespond(cmd);
    });
    const orch = readyOrchestrator(exec);

    await allocateSandbox(orch, "run_stuck");
    // Teardown must still resolve (best-effort) — the sandbox is over either way.
    await orch.stopSandbox("run_stuck");

    // Bounded: exactly the retry budget, not an infinite loop.
    expect(tapDeletes(calls, "afc1")).toBe(3);
    // A lingering device means the index CANNOT be handed to the next sandbox
    // (its `ip tuntap add` would fail) — reserved until the boot sweep.
    expect(reservedIndexes(orch).size).toBe(1);
    // The record itself is gone — the admission slot is released.
    expect(vmCount(orch)).toBe(0);
  });

  it("removeJailCgroup treats an absent cgroup dir as success without burning retries", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    // ENOENT ("already gone") is handled INSIDE the retried op — it must
    // not burn retries + backoff (the cgroup path hits this on every
    // teardown when cgroups are off). A single retry would sleep 60s here,
    // well past the test timeout, so a fast clean resolve proves the first
    // attempt succeeded.
    Reflect.set(orch, "cleanupRetryBaseMs", 60_000);
    const removeJailCgroup = Reflect.get(orch, "removeJailCgroup") as (
      this: FirecrackerOrchestrator,
      jailId: string,
    ) => Promise<void>;

    // No such cgroup dir exists on this host → rmdir answers ENOENT.
    await removeJailCgroup.call(orch, "afc-no-such-jail");
  });
});
