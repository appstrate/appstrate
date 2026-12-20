// SPDX-License-Identifier: Apache-2.0

/**
 * Lifecycle tests for the FirecrackerOrchestrator's kill/stop path — the
 * production stop flow (stopSandbox → killVm → SIGKILL), the bounded reap of
 * a VMM that never exits, and the orphan sweep's POSITIVE kill path (a
 * recorded pid that really IS a firecracker VMM must be killed — the other
 * tests only cover the refusal side, so an always-false identity check would
 * silently leak VMMs).
 *
 * No KVM: the "VMM" is a real host subprocess (sleep/sh), the API socket
 * points at a path nothing listens on (so the graceful SendCtrlAltDel
 * PUT rejects immediately), and host commands are faked. Everything
 * asserted here is the orchestrator's contract, not VMM behavior.
 */

import { describe, it, expect, afterEach, spyOn } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FirecrackerOrchestrator } from "../../orchestrator.ts";
import { fakeHostExec as fakeExec } from "../helpers/fake-host-exec.ts";
import {
  allocateSandbox,
  installFirecrackerDataDir,
  readyOrchestrator,
  vmsOf,
} from "../helpers/orchestrator-fixture.ts";

type BunProcess = ReturnType<typeof Bun.spawn>;

/**
 * Structural view of the orchestrator's private VmRecord — only the fields
 * the kill contract reads. Accessed via Reflect, same precedent as
 * firecracker-orchestrator.test.ts (`initialized`, allocator internals).
 */
interface TestVmRecord {
  runId: string;
  runDir: string;
  apiSocketPath: string;
  proc: BunProcess | null;
  stopping: boolean;
}

/** Real subprocesses standing in for VMMs — always reaped in afterEach. */
const spawned: BunProcess[] = [];
/** Extra temp dirs (decoy binaries) — outside dataDir so the sweep never counts them. */
const extraDirs: string[] = [];

let dataDir: string;
installFirecrackerDataDir("fc-life-test-", (d) => {
  dataDir = d;
});

afterEach(async () => {
  for (const proc of spawned) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already dead.
    }
  }
  spawned.length = 0;
  for (const dir of extraDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  extraDirs.length = 0;
});

/**
 * An allocated sandbox + a real live subprocess as the "VMM". The sandbox's
 * apiSocketPath (tmpdir socket dir) has no listener, so killVm's graceful
 * SendCtrlAltDel fetch rejects fast and the stop path exercises its SIGKILL
 * fallback — exactly the aarch64/dead-socket production branch.
 */
async function liveVm(
  orch: FirecrackerOrchestrator,
  id: string,
  argv: string[] = ["sleep", "30"],
): Promise<TestVmRecord> {
  const vm = await allocateSandbox<TestVmRecord>(orch, id);
  const proc = Bun.spawn(argv);
  spawned.push(proc);
  vm.proc = proc;
  return vm;
}

describe("stopSandbox on a live VM", () => {
  it("SIGKILLs the VMM when the graceful shutdown cannot reach it, then releases the record", async () => {
    const { exec } = fakeExec();
    // Non-zero grace ON PURPOSE — this is the ONE test that must enter
    // `killVm`'s `graceSeconds > 0` block, so the SendCtrlAltDel PUT is
    // actually issued against a socket with no listener and the SIGKILL
    // fallback the test name describes is what we observe. The fixture
    // defaults to 0 so the D-state tests below stay fast; overriding here
    // costs ~1s and is the only way to cover the production path, whose
    // real value is STOP_GRACE_SECONDS.
    const orch = readyOrchestrator(exec, { sigtermGraceSeconds: 1 });
    const vm = await liveVm(orch, "run_live");
    const proc = vm.proc!;

    await orch.stopSandbox("run_live");

    expect(vm.stopping).toBe(true);
    // The process is actually dead — killed, not exited on its own.
    await proc.exited;
    expect(proc.signalCode).toBe("SIGKILL");
    // The record and its run dir went with it.
    expect(vmsOf(orch).has("run_live")).toBe(false);
    expect(await Bun.file(join(vm.runDir, "state.json")).exists()).toBe(false);
  });
});

describe("cleanupOrphans positive kill path", () => {
  // Linux-only: pidIsOurVmm reads /proc/<pid>/cmdline, which does not
  // exist on macOS — there the guard refuses (fail-closed), which the
  // negative tests in firecracker-orchestrator.test.ts already cover.
  // This test DOES run in the Linux CI job (vm-smoke.sh runs the whole
  // directory), so an always-false identity check cannot regress silently.
  it.skipIf(process.platform !== "linux")(
    "kills a recorded pid whose /proc identity matches this run's VMM",
    async () => {
      // Decoy VMM: a copy of /bin/sh named "firecracker" parked in
      // sleep, with the recorded API socket path as a positional param —
      // its /proc/<pid>/cmdline then satisfies BOTH identity checks
      // (argv contains "firecracker", argv includes the socket path)
      // without needing KVM.
      const binDir = await mkdtemp(join(tmpdir(), "fc-decoy-"));
      extraDirs.push(binDir);
      const decoyBin = join(binDir, "firecracker");
      await Bun.write(decoyBin, Bun.file("/bin/sh"));
      await chmod(decoyBin, 0o755);
      const socketPath = join(binDir, "decoy-api.sock");
      const decoy = Bun.spawn([decoyBin, "-c", "sleep 30", "decoy", socketPath]);
      spawned.push(decoy);

      // Wait until /proc shows the post-exec argv (posix_spawn race).
      const cmdlineReady = async (): Promise<boolean> => {
        try {
          const cmdline = await Bun.file(`/proc/${decoy.pid}/cmdline`).text();
          const argv = cmdline.split("\0");
          return argv.some((a) => a.includes("firecracker")) && argv.includes(socketPath);
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 40 && !(await cmdlineReady()); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(await cmdlineReady()).toBe(true);

      const runDir = join(dataDir, "run_orphan");
      await mkdir(runDir, { recursive: true });
      await writeFile(
        join(runDir, "state.json"),
        JSON.stringify({
          runId: "run_orphan",
          tapDevice: "afc9",
          pid: decoy.pid,
          apiSocketPath: socketPath,
        }),
      );

      const { exec, calls } = fakeExec();
      const orch = readyOrchestrator(exec);
      const report = await orch.cleanupOrphans();

      expect(report.vmms).toBe(1); // the kill was issued and counted
      expect(report.sandboxes).toBe(1);
      await decoy.exited;
      expect(decoy.signalCode).toBe("SIGKILL");
      // The rest of the run's residue is reclaimed too.
      expect(calls.map((c) => c.cmd.join(" "))).toContain("ip link del afc9");
      expect(await Bun.file(join(runDir, "state.json")).exists()).toBe(false);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "kills a PRE-SPAWN orphan found by its api socket when state.json has no pid",
    async () => {
      // Same decoy as above, but the state file records ONLY the api socket
      // (no pid) — the daemon-crash-before-pid-write window. The /proc scan
      // must locate and kill it by the socket path alone.
      const binDir = await mkdtemp(join(tmpdir(), "fc-decoy-prespawn-"));
      extraDirs.push(binDir);
      const decoyBin = join(binDir, "firecracker");
      await Bun.write(decoyBin, Bun.file("/bin/sh"));
      await chmod(decoyBin, 0o755);
      const socketPath = join(binDir, "decoy-api.sock");
      const decoy = Bun.spawn([decoyBin, "-c", "sleep 30", "decoy", socketPath]);
      spawned.push(decoy);

      const cmdlineReady = async (): Promise<boolean> => {
        try {
          const cmdline = await Bun.file(`/proc/${decoy.pid}/cmdline`).text();
          const argv = cmdline.split("\0");
          return argv.some((a) => a.includes("firecracker")) && argv.includes(socketPath);
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 40 && !(await cmdlineReady()); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(await cmdlineReady()).toBe(true);

      const runDir = join(dataDir, "run_prespawn");
      await mkdir(runDir, { recursive: true });
      await writeFile(
        join(runDir, "state.json"),
        JSON.stringify({ runId: "run_prespawn", tapDevice: "afc11", apiSocketPath: socketPath }),
      );

      const { exec } = fakeExec();
      const orch = readyOrchestrator(exec);
      const report = await orch.cleanupOrphans();

      expect(report.vmms).toBe(1); // found + killed via the socket path
      await decoy.exited;
      expect(decoy.signalCode).toBe("SIGKILL");
      expect(await Bun.file(join(runDir, "state.json")).exists()).toBe(false);
    },
  );

  // Jailed orphan identity: inside the chroot every VMM shares the same
  // exec path, so the sweep matches "exec'd as firecracker (argv[0] gate)
  // AND (jailer-injected `--id` == recorded jailId OR /proc root == the
  // recorded chroot)". The `--id` branch is exercisable unprivileged: a
  // decoy carrying the flag pair in its argv.
  it.skipIf(process.platform !== "linux")(
    "kills a jailed orphan matched by the jailer-injected --id (argv gate still required)",
    async () => {
      const binDir = await mkdtemp(join(tmpdir(), "fc-decoy-jail-"));
      extraDirs.push(binDir);
      const decoyBin = join(binDir, "firecracker");
      await Bun.write(decoyBin, Bun.file("/bin/sh"));
      await chmod(decoyBin, 0o755);
      // Positional args after `-c <script>` land in the decoy's cmdline —
      // mirroring the `--id <jailId>` the jailer injects into every VMM.
      const decoy = Bun.spawn([decoyBin, "-c", "sleep 30", "sh", "--id", "fc-abcdef123456-3"]);
      spawned.push(decoy);

      const cmdlineReady = async (): Promise<boolean> => {
        try {
          const cmdline = await Bun.file(`/proc/${decoy.pid}/cmdline`).text();
          const argv = cmdline.split("\0");
          return argv.some((a) => a.includes("firecracker")) && argv.includes("--id");
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 40 && !(await cmdlineReady()); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(await cmdlineReady()).toBe(true);

      const runDir = join(dataDir, "run_jailed_orphan");
      await mkdir(runDir, { recursive: true });
      await writeFile(
        join(runDir, "state.json"),
        JSON.stringify({
          runId: "run_jailed_orphan",
          tapDevice: "afc13",
          jailId: "fc-abcdef123456-3",
          jailUid: 64_003,
          chrootPath: join(binDir, "nonexistent-chroot", "root"),
        }),
      );

      const { exec } = fakeExec();
      const orch = readyOrchestrator(exec);
      const report = await orch.cleanupOrphans();

      expect(report.vmms).toBe(1);
      await decoy.exited;
      expect(decoy.signalCode).toBe("SIGKILL");
    },
  );

  it.skipIf(process.platform !== "linux")(
    "never kills by uid alone — a same-uid firecracker-argv0 process without the run's --id survives",
    async () => {
      // The old sweep uid branch would false-kill this decoy (same uid as
      // the recorded jailUid, argv0 gate satisfied, but a DIFFERENT run).
      const binDir = await mkdtemp(join(tmpdir(), "fc-decoy-samuid-"));
      extraDirs.push(binDir);
      const decoyBin = join(binDir, "firecracker");
      await Bun.write(decoyBin, Bun.file("/bin/sh"));
      await chmod(decoyBin, 0o755);
      const decoy = Bun.spawn([decoyBin, "-c", "sleep 30", "sh", "--id", "fc-000000000000-9"]);
      spawned.push(decoy);
      for (let i = 0; i < 40; i++) {
        const ready = await Bun.file(`/proc/${decoy.pid}/cmdline`)
          .text()
          .then((c) => c.includes("firecracker"))
          .catch(() => false);
        if (ready) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const runDir = join(dataDir, "run_other");
      await mkdir(runDir, { recursive: true });
      await writeFile(
        join(runDir, "state.json"),
        JSON.stringify({
          runId: "run_other",
          tapDevice: "afc15",
          jailId: "fc-111111111111-2",
          jailUid: process.getuid?.() ?? 0,
          chrootPath: join(dataDir, "nonexistent", "root"),
        }),
      );

      const { exec } = fakeExec();
      const orch = readyOrchestrator(exec);
      const report = await orch.cleanupOrphans();

      expect(report.vmms).toBe(0); // decoy untouched
      expect(decoy.signalCode).toBe(null);
    },
  );

  it("kills nothing on a corrupted state file whose identities match no process", async () => {
    const runDir = join(dataDir, "run_bad_state");
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, "state.json"),
      JSON.stringify({
        runId: "run_bad_state",
        tapDevice: "afc14",
        jailId: "fc-deadbeef0000-4",
        jailUid: 0,
        chrootPath: join(dataDir, "nonexistent", "root"),
      }),
    );

    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const report = await orch.cleanupOrphans();

    expect(report.vmms).toBe(0); // nothing killed
    expect(report.sandboxes).toBe(1); // dir still reclaimed
  });
});

describe("bounded VMM reap after SIGKILL (D-state guard)", () => {
  it("clears losing graceful and reap timers after a prompt VMM exit", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const vm = await allocateSandbox<TestVmRecord>(orch, "run_prompt_exit");
    const proc = Bun.spawn(["sh", "-c", "exit 0"]);
    spawned.push(proc);
    await proc.exited;
    vm.proc = proc;

    const reapTimeoutMs = 17;
    const graceTimeoutMs = 23;
    Reflect.set(orch, "vmmReapTimeoutMs", reapTimeoutMs);
    const killVm = Reflect.get(orch, "killVm") as (
      v: unknown,
      graceSeconds: number,
    ) => Promise<boolean>;

    const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
    const setTimeoutSpy = spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout");
    try {
      // Already-exited proc: both timeout promises lose their race. They
      // must still be reclaimed or Bun keeps the process alive until the
      // last timeout expires (10 seconds in production).
      expect(await killVm.call(orch, vm, graceTimeoutMs / 1000)).toBe(true);
      expect(await killVm.call(orch, vm, 0)).toBe(true);

      for (const timeoutMs of [graceTimeoutMs, reapTimeoutMs]) {
        const callIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === timeoutMs);
        expect(callIndex).toBeGreaterThanOrEqual(0);
        const timer = setTimeoutSpy.mock.results[callIndex]?.value;
        expect(clearTimeoutSpy.mock.calls.some(([cleared]) => cleared === timer)).toBe(true);
      }
    } finally {
      for (const result of setTimeoutSpy.mock.results) {
        if (result.type === "return") {
          realClearTimeout(result.value as ReturnType<typeof setTimeout>);
        }
      }
      clearTimeoutSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  });

  it("stopSandbox returns even when the VMM never reaps", async () => {
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const vm = await allocateSandbox<TestVmRecord>(orch, "run_dstate");
    // A VMM wedged in D-state ignores even SIGKILL: its `exited` promise
    // never settles. The kill path must time-box the reap (here shrunk
    // from the production 10s) instead of hanging cancel/teardown.
    Reflect.set(orch, "vmmReapTimeoutMs", 50);
    vm.proc = {
      pid: 999_999,
      exitCode: null,
      signalCode: null,
      kill() {},
      exited: new Promise<number>(() => {}),
    } as unknown as BunProcess;

    await orch.stopSandbox("run_dstate");

    expect(vm.stopping).toBe(true);
    // The abandoned reap still releases the record.
    expect(vmsOf(orch).has("run_dstate")).toBe(false);
  });

  it("the failed-boot kill path is bounded too (startSandbox catch → destroyVm → killVm)", async () => {
    // Direct unit of the same guarantee for the other waiter on a
    // never-reaping VMM: killVm(vm, 0) returns within the (shrunk) reap
    // bound instead of awaiting `exited` raw.
    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    const vm = await allocateSandbox<TestVmRecord>(orch, "run_dstate_kill");
    Reflect.set(orch, "vmmReapTimeoutMs", 50);
    vm.proc = {
      pid: 999_997,
      exitCode: null,
      signalCode: null,
      kill() {},
      exited: new Promise<number>(() => {}),
    } as unknown as BunProcess;
    const killVm = Reflect.get(orch, "killVm") as (v: unknown, g: number) => Promise<boolean>;
    const start = Date.now();
    expect(await killVm.call(orch, vm, 0)).toBe(false);
    expect(Date.now() - start).toBeLessThan(5_000);
  });
});

describe("orphan sweep containment (S-10)", () => {
  it("refuses to rm a chrootPath outside the jail base (corrupted state.json)", async () => {
    // A directory OUTSIDE the data dir tree, referenced by a corrupted
    // state file — the recursive root rm must be contained to the jail
    // base, never aimed at arbitrary host paths.
    const outsideDir = await mkdtemp(join(tmpdir(), "fc-outside-"));
    extraDirs.push(outsideDir);
    await mkdir(join(outsideDir, "root"), { recursive: true });
    await writeFile(join(outsideDir, "canary.txt"), "still here");

    const runDir = join(dataDir, "run_escape");
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, "state.json"),
      JSON.stringify({
        runId: "run_escape",
        tapDevice: "afc16",
        jailId: "fc-222222222222-1",
        jailUid: 64_001,
        chrootPath: join(outsideDir, "root"),
      }),
    );

    const { exec } = fakeExec();
    const orch = readyOrchestrator(exec);
    await orch.cleanupOrphans();

    // The out-of-base tree survived; the run dir itself was reclaimed.
    expect(await Bun.file(join(outsideDir, "canary.txt")).text()).toBe("still here");
    expect(await Bun.file(join(runDir, "state.json")).exists()).toBe(false);
  });
});
