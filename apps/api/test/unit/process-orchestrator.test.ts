// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach, afterEach, afterAll, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, rm, stat, symlink, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  ProcessOrchestrator,
  _setDataDirForTesting,
} from "../../src/services/orchestrator/process-orchestrator.ts";
import { logger } from "../../src/lib/logger.ts";

/**
 * A scratch run-data directory, NOT the live `./data/runs`.
 *
 * This file used to `resolve("./data/runs")` — the same expression the source
 * uses — and `rm -rf` it in `beforeEach`. API tests must run from the repo root,
 * so that is the real directory a `bun run dev` session writes run pidfiles
 * into: running the unit suite beside a dev server destroyed its pidfiles, and
 * two concurrent test sessions wiped each other. The source now takes a
 * test-only override for exactly this.
 */
const DATA_DIR = await mkdtemp(join(tmpdir(), "appstrate-test-runs-"));
_setDataDirForTesting(DATA_DIR);

let orchestrator: ProcessOrchestrator;

afterEach(async () => {
  // The boundaries a test left standing, read before shutdown() forgets them:
  // a workload TMPDIR that outlives its test fails the next creation for that
  // run id.
  const standing = [
    ...((
      orchestrator as unknown as { sidecarPorts: Map<string, unknown> } | undefined
    )?.sidecarPorts.keys() ?? []),
  ];
  await orchestrator?.shutdown();
  for (const runId of standing) {
    await orchestrator.removeIsolationBoundary({
      id: join(DATA_DIR, runId),
      name: `process-${runId}`,
      workspace: { kind: "directory", path: workspaceDirFor(runId) },
    } as Parameters<ProcessOrchestrator["removeIsolationBoundary"]>[0]);
  }
});

afterAll(async () => {
  _setDataDirForTesting();
  await rm(DATA_DIR, { recursive: true, force: true });
});

/** Wipe the scratch data dir so each test starts from a known empty state. */
async function resetDataDir() {
  await rm(DATA_DIR, { recursive: true, force: true });
  await mkdir(DATA_DIR, { recursive: true });
}

/** Where the orchestrator keeps a run's workspace — mirrors workspaceDirFor(). */
function workspaceDirFor(runId: string): string {
  return join(tmpdir(), `appstrate-ws-${runId}`);
}

const TMP_ROLES = ["sidecar", "agent"] as const;

/**
 * Where the orchestrator keeps a workload's `TMPDIR` — mirrors tmpDirFor(). The
 * two tests that ask a spawned workload for its `os.tmpdir()` hold them in step.
 */
function tmpDirFor(runId: string, role: (typeof TMP_ROLES)[number]): string {
  const tag = new Bun.CryptoHasher("sha256").update(`${role}:${runId}`).digest("hex").slice(0, 12);
  return join(tmpdir(), `appstrate-tmp-${tag}`);
}

const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

/**
 * Source of a workload stand-in that reports the directory its own
 * `os.tmpdir()` resolves to, leaves a directory there, and idles.
 */
function tmpdirReporter(report: string): string {
  return `import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
const made = mkdtempSync(join(tmpdir(), "left-"));
await Bun.write(${JSON.stringify(report)}, JSON.stringify({ tmpdir: tmpdir(), made }));
setInterval(() => {}, 60000);`;
}

/** What a {@link tmpdirReporter} workload reported, once it has. */
async function readTmpdirReport(report: string): Promise<{ tmpdir: string; made: string }> {
  for (let i = 0; i < 100 && !(await Bun.file(report).exists()); i++) await Bun.sleep(50);
  return Bun.file(report).json();
}

/**
 * Write the ownership marker that tells a boot sweep which platform process
 * created a run. Mirrors what createIsolationBoundary writes.
 */
async function writeOwnerMarker(runId: string, ownerPid: number): Promise<void> {
  const dir = workspaceDirFor(runId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, ".appstrate-owner"), String(ownerPid));
}

/** Spawn a long-lived child process and return its pid. Caller must kill it. */
function spawnSleeper(): number {
  const proc = Bun.spawn(["bun", "-e", "setInterval(()=>{},60000)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  if (!proc.pid) throw new Error("Failed to spawn sleeper");
  return proc.pid;
}

/** Wait for `process.kill(pid, 0)` to throw ESRCH (i.e. pid is gone). */
async function waitForExit(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

describe("ProcessOrchestrator", () => {
  describe("createIsolationBoundary / removeIsolationBoundary", () => {
    it("creates a directory and removes it", async () => {
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();

      const boundary = await orchestrator.createIsolationBoundary("test-run-1");
      expect(boundary.name).toBe("process-test-run-1");
      expect(existsSync(boundary.id)).toBe(true);

      await orchestrator.removeIsolationBoundary(boundary);
      expect(existsSync(boundary.id)).toBe(false);
    });

    it("removeIsolationBoundary is idempotent", async () => {
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();

      const boundary = await orchestrator.createIsolationBoundary("test-run-2");
      await orchestrator.removeIsolationBoundary(boundary);
      await orchestrator.removeIsolationBoundary(boundary); // should not throw
    });

    it("attaches a shared workspace directory under os.tmpdir()", async () => {
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();

      const boundary = await orchestrator.createIsolationBoundary("test-run-ws");
      expect(boundary.workspace.kind).toBe("directory");
      if (boundary.workspace.kind !== "directory") throw new Error("unreachable");
      expect(boundary.workspace.path).toContain("appstrate-ws-test-run-ws");
      expect(existsSync(boundary.workspace.path)).toBe(true);

      await orchestrator.removeIsolationBoundary(boundary);
      expect(existsSync(boundary.workspace.path)).toBe(false);
    });

    it("creates one TMPDIR per workload: the agent's private, the sidecar's searchable", async () => {
      // With a setuid runner wrapper, integration runners read their bundle and
      // the run CA in place below the sidecar's TMPDIR, each on a uid of its
      // own: they must be able to traverse it, and nothing more.
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();
      const runId = "test-run-tmp-modes";

      const boundary = await orchestrator.createIsolationBoundary(runId);
      try {
        expect(await modeOf(tmpDirFor(runId, "sidecar"))).toBe(0o711);
        expect(await modeOf(tmpDirFor(runId, "agent"))).toBe(0o700);
      } finally {
        await orchestrator.removeIsolationBoundary(boundary);
      }
    });

    it("keeps the sidecar's TMPDIR searchable under a restrictive umask", async () => {
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();
      const runId = "test-run-tmp-umask";

      const previous = process.umask(0o077);
      let boundary;
      try {
        boundary = await orchestrator.createIsolationBoundary(runId);
        expect(await modeOf(tmpDirFor(runId, "sidecar"))).toBe(0o711);
      } finally {
        process.umask(previous);
        if (boundary) await orchestrator.removeIsolationBoundary(boundary);
      }
    });

    it("removes each workload's TMPDIR with everything left in it", async () => {
      // Both workloads are SIGKILLed at teardown: what they left is still there.
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();
      const runId = "test-run-tmp-teardown";

      const boundary = await orchestrator.createIsolationBoundary(runId);
      try {
        for (const role of TMP_ROLES) {
          await mkdir(join(tmpDirFor(runId, role), "left"));
          await writeFile(join(tmpDirFor(runId, role), "left", "file"), "by a killed workload");
        }
      } finally {
        await orchestrator.removeIsolationBoundary(boundary);
      }

      for (const role of TMP_ROLES) expect(existsSync(tmpDirFor(runId, role))).toBe(false);
    });

    // Root removes a read-only directory's entries, so nothing fails to report.
    it.skipIf(process.getuid?.() === 0)(
      "reports a directory it could not remove, without failing the teardown",
      async () => {
        // What an agent's shell leaves behind, e.g. a read-only module cache.
        // The boot sweep finds a run's TMPDIRs through the workspace this same
        // call removes: a failure nobody is told about is never seen again.
        orchestrator = new ProcessOrchestrator();
        await orchestrator.initialize();
        const runId = "test-run-tmp-stuck";
        const agentTmp = tmpDirFor(runId, "agent");
        const readOnly = join(agentTmp, "read-only");

        const boundary = await orchestrator.createIsolationBoundary(runId);
        await mkdir(readOnly);
        await writeFile(join(readOnly, "file"), "cannot be unlinked");
        await chmod(readOnly, 0o555);
        const warn = spyOn(logger, "warn").mockImplementation(() => {});
        try {
          await orchestrator.removeIsolationBoundary(boundary);

          const reported = warn.mock.calls.filter(
            ([, data]) => (data as { runId?: string } | undefined)?.runId === runId,
          );
          expect(reported.map(([message]) => message)).toEqual([
            "Failed to remove a run directory",
          ]);
          expect((reported[0]![1] as { error: string }).error).toContain(agentTmp);
          // The other removals went through.
          expect(existsSync(workspaceDirFor(runId))).toBe(false);
          expect(existsSync(tmpDirFor(runId, "sidecar"))).toBe(false);
        } finally {
          warn.mockRestore();
          await chmod(readOnly, 0o755).catch(() => {});
          await rm(agentTmp, { recursive: true, force: true });
        }
      },
    );

    for (const planted of ["directory", "symlink"] as const) {
      it(`refuses a workload TMPDIR path that already exists (${planted})`, async () => {
        // The name hashes a fresh run id under os.tmpdir(): nothing legitimate
        // is there first. Adopting what is would chmod it, and through a
        // symlink hand the sidecar's temp files to whoever planted it.
        orchestrator = new ProcessOrchestrator();
        await orchestrator.initialize();
        const runId = `test-run-tmp-planted-${planted}`;
        const sidecarTmp = tmpDirFor(runId, "sidecar");
        const target =
          planted === "symlink" ? await mkdtemp(join(tmpdir(), "planted-")) : sidecarTmp;
        if (planted === "symlink") await symlink(target, sidecarTmp);
        else await mkdir(target);
        await chmod(target, 0o750);

        try {
          await expect(orchestrator.createIsolationBoundary(runId)).rejects.toThrow("EEXIST");
          expect(await modeOf(target)).toBe(0o750);
        } finally {
          for (const path of [sidecarTmp, target, tmpDirFor(runId, "agent")]) {
            await rm(path, { recursive: true, force: true });
          }
          await rm(workspaceDirFor(runId), { recursive: true, force: true });
        }
      });
    }

    it("advertises coherent loopback sidecar endpoints at boundary creation", async () => {
      // The sidecar's two ports are allocated when the BOUNDARY is created (not
      // lazily in createSidecar) so pi.ts can bake the URLs into the agent
      // env before the sidecar exists — the parallel-boot ordering fix.
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();

      const boundary = await orchestrator.createIsolationBoundary("test-run-endpoints");
      const { sidecarUrl, llmProxyUrl, forwardProxyUrl, noProxy } = boundary.sidecarEndpoints;
      const port = Number(new URL(sidecarUrl).port);
      expect(port).toBeGreaterThan(0);
      expect(llmProxyUrl).toBe(`${sidecarUrl}/llm`);
      const forwardProxyPort = Number(new URL(forwardProxyUrl).port);
      expect(forwardProxyPort).toBeGreaterThan(0);
      expect(forwardProxyPort).not.toBe(port);
      expect(noProxy).toContain("localhost");

      await orchestrator.removeIsolationBoundary(boundary);
    });
  });

  describe("cleanupOrphans", () => {
    beforeEach(async () => {
      await resetDataDir();
    });

    it("returns zero workloads + boundaries when DATA_DIR is empty (workspace reap is incidental)", async () => {
      orchestrator = new ProcessOrchestrator();
      const report = await orchestrator.cleanupOrphans();
      expect(report.workloads).toBe(0);
      expect(report.isolationBoundaries).toBe(0);
      // `report.workspaces` is deliberately NOT asserted. The workspace reap
      // sweeps `os.tmpdir()` globally — unlike the run-data directory above,
      // which this file now scopes to a scratch path — so concurrent tests and
      // leftovers from prior runs both contribute. A `toBeGreaterThanOrEqual(0)`
      // stood here, which reads as an assertion and is one no count can fail.
      // Pinning it needs the workspace root injectable too; until then, silence
      // is more honest than a green that proves nothing.
    });

    it("removes a boundary directory whose pidfile points at a dead pid", async () => {
      const dir = join(DATA_DIR, "orphan-dead");
      await mkdir(dir, { recursive: true });
      // 99999999 is well above /proc/sys/kernel/pid_max defaults, so it's safe
      // to assume no live process owns it.
      await writeFile(join(dir, "sidecar.pid"), "99999999");

      orchestrator = new ProcessOrchestrator();
      const report = await orchestrator.cleanupOrphans();

      expect(report.isolationBoundaries).toBe(1);
      expect(report.workloads).toBe(0);
      expect(existsSync(dir)).toBe(false);
    });

    it("kills a live orphan process and removes its boundary directory", async () => {
      const pid = spawnSleeper();
      const dir = join(DATA_DIR, "orphan-live");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "sidecar.pid"), String(pid));

      try {
        orchestrator = new ProcessOrchestrator();
        const report = await orchestrator.cleanupOrphans();

        expect(report.workloads).toBe(1);
        expect(report.isolationBoundaries).toBe(1);
        expect(existsSync(dir)).toBe(false);
        expect(await waitForExit(pid)).toBe(true);
      } finally {
        // Defensive: if the test fails, make sure we don't leak the sleeper.
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already dead
        }
      }
    });

    it("ignores malformed pidfiles but still wipes the boundary", async () => {
      const dir = join(DATA_DIR, "orphan-garbage");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "sidecar.pid"), "not-a-pid");

      orchestrator = new ProcessOrchestrator();
      const report = await orchestrator.cleanupOrphans();

      expect(report.isolationBoundaries).toBe(1);
      expect(report.workloads).toBe(0);
      expect(existsSync(dir)).toBe(false);
    });

    it("preserves a boundary owned by a live sibling instance (#1130)", async () => {
      // The regression: DATA_DIR is cwd-relative, so two `bun run dev`
      // sessions from the same checkout share it. Booting the second one
      // SIGKILLed the first one's live agent and deleted its boundary —
      // the sweep probed `kill(pid, 0)`, saw the workload was ALIVE, and
      // killed it for exactly that reason.
      const workloadPid = spawnSleeper();
      const ownerPid = spawnSleeper();
      const runId = "sibling-live";
      const dir = join(DATA_DIR, runId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "sidecar.pid"), String(workloadPid));
      await writeOwnerMarker(runId, ownerPid);

      try {
        orchestrator = new ProcessOrchestrator();
        const report = await orchestrator.cleanupOrphans();

        expect(report.workloads).toBe(0);
        expect(report.isolationBoundaries).toBe(0);
        expect(existsSync(dir)).toBe(true);
        // The sibling's workload is still running.
        expect(() => process.kill(workloadPid, 0)).not.toThrow();
      } finally {
        await rm(workspaceDirFor(runId), { recursive: true, force: true });
        for (const pid of [workloadPid, ownerPid]) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already dead
          }
        }
      }
    });

    it("preserves the workspace of a live sibling started from another worktree (#1130)", async () => {
      // Worktrees get their own DATA_DIR but share os.tmpdir(), so the
      // workspace sweep is the one path that sees across them. It used to
      // `rm -rf` a running agent's /workspace mid-run: the uid filter it
      // relied on does not separate two instances run by the same user.
      const ownerPid = spawnSleeper();
      const runId = "sibling-worktree";
      const workspace = workspaceDirFor(runId);
      await mkdir(workspace, { recursive: true });
      await writeOwnerMarker(runId, ownerPid);
      await writeFile(join(workspace, "output.txt"), "work in progress");

      try {
        orchestrator = new ProcessOrchestrator();
        await orchestrator.cleanupOrphans();

        expect(existsSync(join(workspace, "output.txt"))).toBe(true);
      } finally {
        await rm(workspace, { recursive: true, force: true });
        try {
          process.kill(ownerPid, "SIGKILL");
        } catch {
          // Already dead
        }
      }
    });

    it("reclaims a workspace whose owning instance is gone (#1130)", async () => {
      // The other half of the invariant: a dead owner is what makes residue
      // reclaimable, so a crashed instance's leftovers must still be reaped.
      const runId = "owner-dead";
      const workspace = workspaceDirFor(runId);
      await mkdir(workspace, { recursive: true });
      await writeOwnerMarker(runId, 99999999);

      orchestrator = new ProcessOrchestrator();
      await orchestrator.cleanupOrphans();

      expect(existsSync(workspace)).toBe(false);
    });

    it("reclaims the workload TMPDIRs of a dead owner's run, whether or not its boundary is visible", async () => {
      // A crashed platform never reaches removeIsolationBoundary, so this sweep
      // is the only thing that reclaims what its workloads wrote. The run-data
      // directory is cwd-relative: a platform rebooted from another worktree
      // sees the crashed run's workspace in os.tmpdir(), not its boundary.
      const ownerPid = spawnSleeper();
      const here = "tmp-owner-dead-here";
      const elsewhere = "tmp-owner-dead-elsewhere";
      const live = "tmp-owner-live";
      const runs = [here, elsewhere, live];
      for (const runId of runs) {
        for (const role of TMP_ROLES) {
          await mkdir(tmpDirFor(runId, role), { recursive: true });
          await writeFile(join(tmpDirFor(runId, role), "left"), "behind");
        }
        await writeOwnerMarker(runId, runId === live ? ownerPid : 99999999);
      }
      for (const runId of [here, live]) await mkdir(join(DATA_DIR, runId), { recursive: true });

      try {
        orchestrator = new ProcessOrchestrator();
        await orchestrator.cleanupOrphans();

        for (const role of TMP_ROLES) {
          expect(existsSync(tmpDirFor(here, role))).toBe(false);
          expect(existsSync(tmpDirFor(elsewhere, role))).toBe(false);
          expect(existsSync(join(tmpDirFor(live, role), "left"))).toBe(true);
        }
      } finally {
        for (const runId of runs) {
          for (const role of TMP_ROLES) {
            await rm(tmpDirFor(runId, role), { recursive: true, force: true });
          }
          await rm(workspaceDirFor(runId), { recursive: true, force: true });
        }
        try {
          process.kill(ownerPid, "SIGKILL");
        } catch {
          // Already dead
        }
      }
    });

    it("is idempotent — second call after a wipe returns zeros", async () => {
      const dir = join(DATA_DIR, "orphan-twice");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "sidecar.pid"), "99999999");

      orchestrator = new ProcessOrchestrator();
      await orchestrator.cleanupOrphans();
      const second = await orchestrator.cleanupOrphans();
      // First sweep wiped the dir + any orphan workspaces; the second
      // call sees no boundary residue but tmpdir() workspaces from
      // *other* concurrent tests can still show up. Pin the boundary
      // + workload zeros; leave workspaces unconstrained.
      expect(second.workloads).toBe(0);
      expect(second.isolationBoundaries).toBe(0);
    });
  });

  describe("createIsolationBoundary ownership marker", () => {
    beforeEach(async () => {
      await resetDataDir();
    });

    it("stamps the creating platform's pid so sibling sweeps can spare the run (#1130)", async () => {
      orchestrator = new ProcessOrchestrator();
      const runId = "marker-write";
      const boundary = await orchestrator.createIsolationBoundary(runId);

      try {
        const marker = join(workspaceDirFor(runId), ".appstrate-owner");
        expect(existsSync(marker)).toBe(true);
        expect((await Bun.file(marker).text()).trim()).toBe(String(process.pid));
      } finally {
        await orchestrator.removeIsolationBoundary(boundary);
      }
    });

    it("takes the marker down with the workspace, so finished runs read as reclaimable", async () => {
      orchestrator = new ProcessOrchestrator();
      const runId = "marker-teardown";
      const boundary = await orchestrator.createIsolationBoundary(runId);

      await orchestrator.removeIsolationBoundary(boundary);

      expect(existsSync(workspaceDirFor(runId))).toBe(false);
    });
  });

  describe("createSidecar (no health gate)", () => {
    beforeEach(async () => {
      await resetDataDir();
    });

    it("returns immediately, allocates a port, writes a pidfile, and registers in stopByRunId", async () => {
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();
      const runId = "test-run-no-gate";
      const boundary = await orchestrator.createIsolationBoundary(runId);

      // Force the sidecar binary to a never-serves-/health script. Under the
      // previous health-gated contract this would have thrown after 5s; under
      // the new contract createSidecar must return immediately and the agent
      // owns the connect retry.
      const fakeSidecar = join(boundary.id, "fake-sidecar.ts");
      await writeFile(fakeSidecar, "setInterval(()=>{},60000);");

      const originalSpawn = Bun.spawn;
      let capturedPid: number | undefined;
      const patchedSpawn = ((cmd: string[], opts: Parameters<typeof Bun.spawn>[1]) => {
        const replaced = cmd[0] === "bun" && cmd[1] === "run" ? ["bun", "run", fakeSidecar] : cmd;
        const proc = originalSpawn(replaced, opts);
        capturedPid = proc.pid;
        return proc;
      }) as typeof Bun.spawn;
      (Bun as { spawn: typeof Bun.spawn }).spawn = patchedSpawn;

      const started = Date.now();
      try {
        const handle = await orchestrator.createSidecar(runId, boundary, { runToken: "tok" });
        const elapsed = Date.now() - started;
        // Fast-return invariant: well under the 5s the old health gate burned.
        expect(elapsed).toBeLessThan(1000);
        expect(handle.runId).toBe(runId);
        expect(handle.role).toBe("sidecar");
      } finally {
        (Bun as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      }

      expect(capturedPid).toBeDefined();
      // Pidfile was written under the boundary directory.
      const remaining = await readdir(boundary.id).catch(() => [] as string[]);
      expect(remaining.includes("sidecar.pid")).toBe(true);
      // stopByRunId finds the registered handle and reports stopped.
      expect(await orchestrator.stopByRunId(runId)).toBe("stopped");
      // The sidecar process is gone after stopByRunId.
      expect(await waitForExit(capturedPid!)).toBe(true);
    }, 10_000);

    it("pins the sidecar's integration runtime adapter to 'process'", async () => {
      // The sidecar picks its integration runtime only from this variable, so a
      // process run pins it: integrations spawn as host subprocesses, like the run.
      const runId = "test-run-integ-adapter";
      const boundary = await orchestrator.createIsolationBoundary(runId);
      const fakeSidecar = join(boundary.id, "fake-sidecar.ts");
      await writeFile(fakeSidecar, "setInterval(()=>{},60000);");

      const originalSpawn = Bun.spawn;
      let capturedEnv: Record<string, string> | undefined;
      const patchedSpawn = ((cmd: string[], opts: Parameters<typeof Bun.spawn>[1]) => {
        const replaced = cmd[0] === "bun" && cmd[1] === "run" ? ["bun", "run", fakeSidecar] : cmd;
        capturedEnv = (opts as { env?: Record<string, string> } | undefined)?.env;
        return originalSpawn(replaced, opts);
      }) as typeof Bun.spawn;
      (Bun as { spawn: typeof Bun.spawn }).spawn = patchedSpawn;
      try {
        await orchestrator.createSidecar(runId, boundary, { runToken: "tok" });
      } finally {
        (Bun as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      }
      expect(capturedEnv?.INTEGRATION_RUNTIME_ADAPTER).toBe("process");
      // The host's every interface is reachable: the sidecar and its forward proxy bind loopback.
      expect(capturedEnv?.LISTEN_HOST).toBe("127.0.0.1");
      await orchestrator.stopByRunId(runId);
    }, 10_000);

    it("gives the sidecar the run's scratch directory as its os.tmpdir()", async () => {
      // Asked of the spawned process itself: it reports the directory its own
      // `os.tmpdir()` resolves to, and creates a directory there the way its
      // integration boot does.
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();
      const runId = "test-run-sidecar-tmpdir";
      const boundary = await orchestrator.createIsolationBoundary(runId);
      const report = join(boundary.id, "tmpdir.json");
      const fakeSidecar = join(boundary.id, "fake-sidecar.ts");
      await writeFile(fakeSidecar, tmpdirReporter(report));

      const originalSpawn = Bun.spawn;
      const patched = ((cmd: string[], opts: Parameters<typeof Bun.spawn>[1]) =>
        originalSpawn(
          cmd[0] === "bun" && cmd[1] === "run" ? ["bun", "run", fakeSidecar] : cmd,
          opts,
        )) as typeof Bun.spawn;
      (Bun as { spawn: typeof Bun.spawn }).spawn = patched;
      let sidecar;
      try {
        sidecar = await orchestrator.createSidecar(runId, boundary, { runToken: "tok" });
      } finally {
        (Bun as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      }

      let made: string | undefined;
      try {
        const seen = await readTmpdirReport(report);
        made = seen.made;
        // SIGKILL, as at the end of a run: the sidecar removes nothing itself.
        await orchestrator.removeWorkload(sidecar);

        expect(seen.tmpdir).toBe(tmpDirFor(runId, "sidecar"));
        // macOS sun_path: 48 (os.tmpdir()) + 1 + name + 21 (`/mitm-XXXXXX/999.sock`) <= 103.
        expect(Buffer.byteLength(basename(seen.tmpdir))).toBeLessThanOrEqual(33);
        expect(existsSync(made)).toBe(true);
        await orchestrator.removeIsolationBoundary(boundary);
        expect(existsSync(made)).toBe(false);
      } finally {
        await orchestrator.stopByRunId(runId);
        await orchestrator.removeIsolationBoundary(boundary);
        if (made) await rm(made, { recursive: true, force: true });
      }
    }, 10_000);
  });

  // The host's own proxy variables never reach a workload: Bun's fetch honours
  // them over an explicit `proxy` (and sends NO_PROXY hosts direct), so an
  // inherited one would reroute the sidecar's upstream. Its route is the spec's
  // `proxyUrl` (the instance's PROXY_URL); the agent's is the sidecar.
  describe("proxy environment", () => {
    const HOST_PROXY_ENV = {
      HTTP_PROXY: "http://host-proxy.test:1",
      https_proxy: "http://host-proxy.test:2",
      ALL_PROXY: "http://host-proxy.test:3",
      no_proxy: "api.anthropic.test",
      PROXY_URL: "http://host-proxy.test:4",
    };
    const STRIPPED = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((k) => [
      k,
      k.toLowerCase(),
    ]);

    let saved: Record<string, string | undefined>;
    beforeEach(async () => {
      await resetDataDir();
      saved = Object.fromEntries(Object.keys(HOST_PROXY_ENV).map((k) => [k, process.env[k]]));
      Object.assign(process.env, HOST_PROXY_ENV);
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();
    });
    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    /** Spawns `start` with an idle stand-in for the entrypoint, returning the env it was given. */
    async function spawnedEnv(dir: string, start: () => Promise<unknown>) {
      const fake = join(dir, "fake-entrypoint.ts");
      await writeFile(fake, "setInterval(()=>{},60000);");
      const originalSpawn = Bun.spawn;
      let env: Record<string, string> | undefined;
      (Bun as { spawn: typeof Bun.spawn }).spawn = ((
        cmd: string[],
        opts: Parameters<typeof Bun.spawn>[1],
      ) => {
        env = (opts as { env?: Record<string, string> } | undefined)?.env;
        return originalSpawn(
          cmd[0] === "bun" && cmd[1] === "run" ? ["bun", "run", fake] : cmd,
          opts,
        );
      }) as typeof Bun.spawn;
      try {
        await start();
      } finally {
        (Bun as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      }
      return env ?? {};
    }

    for (const proxyUrl of ["http://user:pass@egress.test:3128", undefined]) {
      it(`gives the sidecar the spec's PROXY_URL (${proxyUrl ? "set" : "unset"}) and none of the host's`, async () => {
        const runId = `test-run-proxy-${proxyUrl ? "set" : "unset"}`;
        const boundary = await orchestrator.createIsolationBoundary(runId);
        const env = await spawnedEnv(boundary.id, () =>
          orchestrator.createSidecar(runId, boundary, { runToken: "tok", proxyUrl }),
        );
        try {
          expect(env.PROXY_URL).toBe(proxyUrl);
          for (const key of STRIPPED) expect(env).not.toHaveProperty(key);
          expect(JSON.stringify(env)).not.toContain("host-proxy.test");
        } finally {
          await orchestrator.stopByRunId(runId);
        }
      }, 10_000);
    }

    it("keeps the agent's HTTP(S)_PROXY on the sidecar, whatever the host sets", async () => {
      const runId = "test-run-proxy-agent";
      const boundary = await orchestrator.createIsolationBoundary(runId);
      const forward = boundary.sidecarEndpoints.forwardProxyUrl;
      const handle = await orchestrator.createWorkload(
        {
          runId,
          role: "agent",
          image: "unused-in-process-mode",
          env: { HTTP_PROXY: forward, HTTPS_PROXY: forward },
          resources: { memoryBytes: 512 * 1024 * 1024, nanoCpus: 1_000_000_000 },
        },
        boundary,
      );
      const env = await spawnedEnv(boundary.id, () => orchestrator.startWorkload(handle));
      try {
        expect(env.HTTP_PROXY).toBe(forward);
        expect(env.HTTPS_PROXY).toBe(forward);
        expect(JSON.stringify(env)).not.toContain("host-proxy.test");
      } finally {
        await orchestrator.stopByRunId(runId);
      }
    }, 10_000);
  });

  describe("stopByRunId", () => {
    it("returns not_found for unknown run", async () => {
      orchestrator = new ProcessOrchestrator();
      const result = await orchestrator.stopByRunId("nonexistent-run");
      expect(result).toBe("not_found");
    });
  });

  describe("findAvailablePorts", () => {
    type PortFinder = {
      findAvailablePorts: () => Promise<{ sidecar: number; forwardProxy: number }>;
    };

    it("allocates two distinct ports", async () => {
      orchestrator = new ProcessOrchestrator();
      const ports = await (orchestrator as unknown as PortFinder).findAvailablePorts();
      for (const port of [ports.sidecar, ports.forwardProxy]) {
        expect(port).toBeGreaterThan(0);
        expect(port).toBeLessThan(65536);
      }
      expect(ports.forwardProxy).not.toBe(ports.sidecar);
    });

    it("succeeds on a host where no explicitly requested port is ever free", async () => {
      // The old finder probed port 0, then bound `port + 1` explicitly, and
      // threw after 5 draws whenever that neighbour was taken — CI's
      // `Failed to find available port after retries`. Refusing every
      // explicit port makes that host deterministic.
      const realListen = Bun.listen.bind(Bun);
      const listen = spyOn(Bun, "listen").mockImplementation(((
        options: Parameters<typeof Bun.listen>[0],
      ) => {
        if ((options as { port?: number }).port !== 0) throw new Error("EADDRINUSE");
        return realListen(options);
      }) as typeof Bun.listen);
      try {
        orchestrator = new ProcessOrchestrator();
        const ports = await (orchestrator as unknown as PortFinder).findAvailablePorts();
        expect(listen).toHaveBeenCalled();
        for (const [options] of listen.mock.calls) {
          expect((options as { hostname?: string }).hostname).toBe("127.0.0.1");
        }
        expect(ports.forwardProxy).not.toBe(ports.sidecar);
      } finally {
        listen.mockRestore();
      }
    });

    it("redraws when both probes report the same port", async () => {
      // `bun --hot` (the dev server) hot-reloads a second `Bun.serve()` into
      // the first, so a Bun.serve-based finder handed out one port twice and
      // the sidecar refused to boot. A draw that yields two equal ports must
      // be rejected, never returned.
      const realListen: (
        options: Bun.TCPSocketListenOptions<undefined>,
      ) => Bun.TCPSocketListener<undefined> = Bun.listen.bind(Bun);
      let calls = 0;
      let firstPort = 0;
      const listen = spyOn(Bun, "listen").mockImplementation(((
        options: Bun.TCPSocketListenOptions<undefined>,
      ) => {
        const listener = realListen(options);
        calls++;
        if (calls === 1) firstPort = listener.port;
        if (calls === 2) {
          return { port: firstPort, stop: (force?: boolean) => listener.stop(force) };
        }
        return listener;
      }) as typeof Bun.listen);
      try {
        orchestrator = new ProcessOrchestrator();
        const ports = await (orchestrator as unknown as PortFinder).findAvailablePorts();
        expect(calls).toBeGreaterThan(2);
        expect(ports.forwardProxy).not.toBe(ports.sidecar);
      } finally {
        listen.mockRestore();
      }
    });
  });

  /**
   * `pendingSpecs` retains the agent's FULL env — RUN_TOKEN, sink secret,
   * model credentials — until something evicts it. Only `startWorkload`
   * (happy path) and `shutdown` ever did; `removeWorkload` deleted the
   * `processes` entry and left the spec behind. Every sidecar- or
   * upload-failure teardown in `run-launcher/pi.ts` takes exactly that path,
   * so a long-lived process-mode platform accumulated one credential-bearing
   * spec per failed launch, forever.
   *
   * The knock-on was worse than the retention: a later `startWorkload` found
   * the spec but no process entry and returned SILENTLY, leaving the caller
   * to `waitForExit` a process that would never be spawned.
   */
  describe("createWorkload / startWorkload / removeWorkload", () => {
    beforeEach(async () => {
      await resetDataDir();
      orchestrator = new ProcessOrchestrator();
      await orchestrator.initialize();
    });

    /** The private map, read directly — the retention IS the defect. */
    function pendingSpecCount(): number {
      return (orchestrator as unknown as { pendingSpecs: Map<string, unknown> }).pendingSpecs.size;
    }

    async function stageAgent(runId: string, env: Record<string, string> = {}) {
      const boundary = await orchestrator.createIsolationBoundary(runId);
      const handle = await orchestrator.createWorkload(
        {
          runId,
          role: "agent",
          image: "unused-in-process-mode",
          env: { RUN_TOKEN: "run-token-that-must-not-be-retained", ...env },
          resources: { memoryBytes: 512 * 1024 * 1024, nanoCpus: 1_000_000_000 },
        },
        boundary,
      );
      return { boundary, handle };
    }

    /** Swap the agent entrypoint for a fake script (idle by default) so no real run boots. */
    async function withFakeEntrypoint<T>(
      dir: string,
      fn: () => Promise<T>,
      source = "setInterval(()=>{},60000);",
    ): Promise<T> {
      const fake = join(dir, "fake-agent.ts");
      await writeFile(fake, source);
      const originalSpawn = Bun.spawn;
      const patched = ((cmd: string[], opts: Parameters<typeof Bun.spawn>[1]) =>
        originalSpawn(
          cmd[0] === "bun" && cmd[1] === "run" ? ["bun", "run", fake] : cmd,
          opts,
        )) as typeof Bun.spawn;
      (Bun as { spawn: typeof Bun.spawn }).spawn = patched;
      try {
        return await fn();
      } finally {
        (Bun as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      }
    }

    // CONTROL. Passes before and after: the happy path must still consume the
    // spec and actually SPAWN. Without it, a `startWorkload` that threw (or
    // returned) unconditionally would look identical to the fix below.
    it("startWorkload spawns the staged process and consumes its pending spec", async () => {
      const { boundary, handle } = await stageAgent("test-run-start-ok");
      expect(pendingSpecCount()).toBe(1);

      await withFakeEntrypoint(boundary.id, () => orchestrator.startWorkload(handle));

      expect(await readdir(boundary.id)).toContain("agent.pid");
      expect(pendingSpecCount()).toBe(0);
    }, 10_000);

    it("startWorkload hands the run-scoped secrets over on stdin, not in the environment", async () => {
      const { boundary, handle } = await stageAgent("test-run-secret-handover", {
        APPSTRATE_SINK_SECRET: "dummy-sink-secret",
        AGENT_RUN_ID: "test-run-secret-handover",
      });
      const report = join(boundary.id, "report.json");
      await withFakeEntrypoint(
        boundary.id,
        () => orchestrator.startWorkload(handle),
        `await Bun.write(${JSON.stringify(report)}, JSON.stringify({ env: process.env, stdin: await Bun.stdin.text() }));`,
      );

      for (let i = 0; i < 100 && !(await Bun.file(report).exists()); i++) await Bun.sleep(50);
      const { env, stdin } = await Bun.file(report).json();
      expect(env.AGENT_RUN_ID).toBe("test-run-secret-handover");
      expect(env.APPSTRATE_SINK_SECRET).toBeUndefined();
      expect(JSON.parse(stdin)).toEqual({ APPSTRATE_SINK_SECRET: "dummy-sink-secret" });
    }, 10_000);

    it("gives the agent a TMPDIR of its own, which the run's spec cannot redirect", async () => {
      // Pi spills large tool output under `os.tmpdir()` and never unlinks it;
      // the agent's shell inherits the same variable.
      const runId = "test-run-agent-tmpdir";
      const { boundary, handle } = await stageAgent(runId, { TMPDIR: "/nonexistent-from-spec" });
      const report = join(boundary.id, "tmpdir.json");
      await withFakeEntrypoint(
        boundary.id,
        () => orchestrator.startWorkload(handle),
        tmpdirReporter(report),
      );

      let made: string | undefined;
      try {
        const seen = await readTmpdirReport(report);
        made = seen.made;
        // SIGKILL, as at the end of a run: the agent removes nothing itself.
        await orchestrator.removeWorkload(handle);

        expect(seen.tmpdir).toBe(tmpDirFor(runId, "agent"));
        // A directory of its own.
        expect(seen.tmpdir).not.toBe(tmpDirFor(runId, "sidecar"));
        expect(existsSync(made)).toBe(true);
        await orchestrator.removeIsolationBoundary(boundary);
        expect(existsSync(made)).toBe(false);
      } finally {
        await orchestrator.stopByRunId(runId);
        await orchestrator.removeIsolationBoundary(boundary);
        if (made) await rm(made, { recursive: true, force: true });
      }
    }, 10_000);

    /** The exit observer's lines for one run: it logs ~100 ms after the exit. */
    async function exitLines(runId: string, act: () => Promise<void>) {
      const info = spyOn(logger, "info").mockImplementation(() => {});
      const error = spyOn(logger, "error").mockImplementation(() => {});
      try {
        await act();
        await Bun.sleep(400);
        const ofRun = (calls: unknown[][]) =>
          calls.filter(([, data]) => (data as { runId?: string })?.runId === runId).map(([m]) => m);
        return { info: ofRun(info.mock.calls), error: ofRun(error.mock.calls) };
      } finally {
        info.mockRestore();
        error.mockRestore();
      }
    }

    it("does not report a workload it stopped itself as a crash", async () => {
      const { boundary, handle } = await stageAgent("test-run-stopped");
      await withFakeEntrypoint(boundary.id, () => orchestrator.startWorkload(handle));

      const lines = await exitLines("test-run-stopped", () => orchestrator.stopWorkload(handle));

      expect(lines).toEqual({ info: ["Subprocess stopped"], error: [] });
    }, 10_000);

    // CONTROL: an exit nobody asked for is still an error line.
    it("reports a workload that exits non-zero on its own", async () => {
      const { boundary, handle } = await stageAgent("test-run-crashed");

      const lines = await exitLines("test-run-crashed", async () => {
        await withFakeEntrypoint(
          boundary.id,
          () => orchestrator.startWorkload(handle),
          "process.exit(3);",
        );
        await orchestrator.waitForExit(handle);
      });

      expect(lines).toEqual({ info: [], error: ["Subprocess exited non-zero"] });
    }, 10_000);

    // `removeWorkload` runs in the `finally` of every run: arriving right
    // after a crash, it must not turn the crash into a requested stop.
    it("still reports a crash when the workload is removed right after it", async () => {
      const { boundary, handle } = await stageAgent("test-run-crash-then-remove");

      const lines = await exitLines("test-run-crash-then-remove", async () => {
        await withFakeEntrypoint(
          boundary.id,
          () => orchestrator.startWorkload(handle),
          "process.exit(3);",
        );
        await orchestrator.waitForExit(handle);
        await orchestrator.removeWorkload(handle);
      });

      expect(lines).toEqual({ info: [], error: ["Subprocess exited non-zero"] });
    }, 10_000);

    it("removeWorkload drops the pending spec, not just the process entry", async () => {
      const { handle } = await stageAgent("test-run-remove-evicts");
      expect(pendingSpecCount()).toBe(1);

      await orchestrator.removeWorkload(handle);

      expect(pendingSpecCount()).toBe(0);
    });

    it("startWorkload after removeWorkload throws, naming both missing halves", async () => {
      const { handle } = await stageAgent("test-run-start-after-remove");
      await orchestrator.removeWorkload(handle);

      const err = await orchestrator.startWorkload(handle).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(Error);
      // BOTH halves gone is what proves the spec was evicted with the process
      // entry: a removeWorkload that dropped only the process entry would
      // report the process entry alone.
      expect((err as Error).message).toContain("pending spec");
      expect((err as Error).message).toContain("process entry");
    });

    it("startWorkload throws for a handle this orchestrator never created", async () => {
      const err = await orchestrator
        .startWorkload({ id: "workload-ghost-agent", runId: "ghost", role: "agent" })
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("workload-ghost-agent");
    });

    it("startWorkload is a no-op for a sidecar, which createSidecar already spawned", async () => {
      // The carve-out that keeps connect-runs working in process mode:
      // `createSidecar` spawns eagerly and stages no pending spec, but the
      // Docker path defers its start, so callers issue the call regardless.
      const runId = "test-run-sidecar-start";
      const boundary = await orchestrator.createIsolationBoundary(runId);
      const fakeSidecar = join(boundary.id, "fake-sidecar.ts");
      await writeFile(fakeSidecar, "setInterval(()=>{},60000);");

      const originalSpawn = Bun.spawn;
      const patched = ((cmd: string[], opts: Parameters<typeof Bun.spawn>[1]) =>
        originalSpawn(
          cmd[0] === "bun" && cmd[1] === "run" ? ["bun", "run", fakeSidecar] : cmd,
          opts,
        )) as typeof Bun.spawn;
      (Bun as { spawn: typeof Bun.spawn }).spawn = patched;
      let sidecar;
      try {
        sidecar = await orchestrator.createSidecar(runId, boundary, { runToken: "tok" });
      } finally {
        (Bun as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      }

      await orchestrator.startWorkload(sidecar); // must not throw
      await orchestrator.stopByRunId(runId);
    }, 10_000);
  });
});
