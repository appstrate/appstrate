// SPDX-License-Identifier: Apache-2.0

/**
 * Process-based orchestrator — runs agents and sidecars as Bun subprocesses.
 * No Docker required. Suitable for development and trusted self-hosted environments.
 *
 * ⚠️ No container isolation: agents can access the local filesystem and network.
 *    Use only with trusted agent code.
 *
 * Agent stdout is redirected to a file via `Bun.file()` and tailed with a
 * sequential read handle, not read from `Bun.spawn({ stdout: "pipe" })`: a
 * piped stream was seen to signal EOF while the agent kept running whenever
 * the event loop served concurrent HTTP traffic (opening any page during a
 * run), so the platform read an empty stream → 0 tokens → a false "could not
 * reach the LLM API" failure. A spawned writer under concurrent `Bun.serve`
 * load does not reproduce it on Linux, but the original trigger was never
 * isolated, so the file stays. Docker mode is unaffected (logs are read via
 * the Docker HTTP API, not a Bun pipe).
 */

import { chmod, mkdir, rm, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getEnv } from "@appstrate/env";
import { getErrorMessage } from "@appstrate/core/errors";
import { splitSecretEnv } from "@appstrate/runner-pi/secret-env";
import { logger } from "../../lib/logger.ts";
import type {
  RunOrchestrator,
  WorkloadHandle,
  WorkloadSpec,
  IsolationBoundary,
  SidecarLaunchSpec,
  CleanupReport,
  StopResult,
} from "@appstrate/core/platform-types";
import { buildBaseSidecarEnv } from "./sidecar-env.ts";
import { drainStream, tailFileLines } from "./subprocess-util.ts";
import { SIGTERM_GRACE_SECONDS } from "./constants.ts";

/**
 * Where per-run pidfiles live. Cwd-relative, and the cwd for anything in
 * `apps/api` is the repo root — so this is the REAL `./data/runs` a
 * `bun run dev` session writes into.
 *
 * Mutable only so a test can point it at a scratch directory.
 * `apps/api/test/unit/process-orchestrator.test.ts` resolved the same
 * `./data/runs` and `rm -rf`'d it in `beforeEach`, which meant running the unit
 * suite beside a live dev server destroyed that server's pidfiles, and two
 * concurrent test sessions wiped each other. There is no other way for the test
 * to isolate itself: the module-level functions below (`ownerIsAlive`,
 * `reapOrphanWorkspaceDirs`) read this directly and take no orchestrator
 * instance.
 */
let dataDir = resolve("./data/runs");

/**
 * @internal Test-only. Point the run-data directory at a scratch path so a test
 * never touches the live one. Pass no argument to restore the default.
 */
export function _setDataDirForTesting(dir?: string): void {
  dataDir = resolve(dir ?? "./data/runs");
}
const SIDECAR_ENTRY = join(import.meta.dir, "../../../../../runtime-pi/sidecar/server.ts");
const AGENT_ENTRY = join(import.meta.dir, "../../../../../runtime-pi/entrypoint.ts");

/**
 * Naming prefix for per-run shared workspace directories. Mirrors the
 * Docker volume prefix in {@link docker.WORKSPACE_VOLUME_PREFIX} so the
 * boot-time orphan reaper can scan tmpdir() and reclaim leaked
 * directories from crashed runs using the same convention.
 */
const WORKSPACE_DIR_PREFIX = "appstrate-ws-";

/** Compute the host path for a run's workspace directory. */
function workspaceDirFor(runId: string): string {
  return join(tmpdir(), `${WORKSPACE_DIR_PREFIX}${runId}`);
}

/**
 * The workloads of a run, each with a `TMPDIR` of its own and that directory's
 * mode. Both are SIGKILLed at teardown and remove nothing themselves, so what
 * they leave under `os.tmpdir()` goes with these directories.
 *
 * The sidecar's is searchable by other uids: where an operator supplies a setuid
 * runner wrapper (without one this mode refuses local runners), its integration
 * runners read their bundle and the run CA in place below it, each on a uid of
 * its own. The entries inside keep their own modes.
 */
const WORKLOAD_TMP_DIRS = [
  { role: "sidecar", mode: 0o711 },
  { role: "agent", mode: 0o700 },
] as const;

type WorkloadRole = (typeof WORKLOAD_TMP_DIRS)[number]["role"];

/**
 * Compute the host path for a workload's `TMPDIR`. Named by a hash rather than
 * the run id: the sidecar binds unix sockets below its own
 * (`<dir>/mitm-XXXXXX/<n>.sock`), and `sun_path` holds 104 bytes on macOS, where
 * `os.tmpdir()` alone takes 48 of them.
 */
function tmpDirFor(runId: string, role: WorkloadRole): string {
  const tag = new Bun.CryptoHasher("sha256").update(`${role}:${runId}`).digest("hex").slice(0, 12);
  return join(tmpdir(), `appstrate-tmp-${tag}`);
}

/** Start removing every workload `TMPDIR` of a run: one promise per directory. */
function removeTmpDirs(runId: string): Promise<void>[] {
  return WORKLOAD_TMP_DIRS.map(({ role }) =>
    rm(tmpDirFor(runId, role), { recursive: true, force: true }),
  );
}

/**
 * Name of the ownership marker written into every run workspace.
 *
 * Holds the pid of the platform process that created the run. It is the
 * ONLY thing that lets a boot-time sweep tell "residue of my own crashed
 * self" apart from "a live sibling instance's run" — the `appstrate-ws-*`
 * naming convention and the uid say nothing about which instance owns a
 * directory, and two `bun run dev` sessions on one host share both.
 *
 * A pid is deliberately enough: pids are global, so `kill(pid, 0)` answers
 * the ownership question from any working directory, which matters because
 * dataDir is cwd-relative and a sibling worktree's pidfiles are invisible
 * from here. Pid reuse can only make a dead owner look alive — it defers a
 * reclaim, it never causes a wrongful kill.
 */
const OWNER_MARKER_FILE = ".appstrate-owner";

/** Absolute path of a run's ownership marker. */
function ownerMarkerPathFor(runId: string): string {
  return join(workspaceDirFor(runId), OWNER_MARKER_FILE);
}

/**
 * Is this run owned by a platform process that is still alive?
 *
 * `false` means the run is reclaimable: the marker is missing (a workspace
 * from before this mechanism existed, or one whose run already finished and
 * had its workspace removed), unparsable, or names a dead process.
 *
 * A marker naming THIS process is also reclaimable. Every caller runs during
 * boot, before this instance has created a single run, so our own pid on a
 * pre-existing marker can only be a recycled pid from a previous life.
 */
async function ownerIsAlive(runId: string): Promise<boolean> {
  const text = await Bun.file(ownerMarkerPathFor(runId))
    .text()
    .catch(() => "");
  const pid = Number(text.trim());
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Scan `os.tmpdir()` for orphaned per-run workspace directories
 * (`appstrate-ws-*`) owned by THIS process's uid and remove them, each with
 * its run's workload `TMPDIR`s: the workspace name is what carries the run id
 * those are named from, whatever the working directory.
 * Boot-time recovery only. Returns the count of dirs reclaimed for the
 * {@link CleanupReport}.
 *
 * A workspace whose {@link OWNER_MARKER_FILE} names a live platform process
 * is preserved: `os.tmpdir()` is shared by every instance on the host
 * regardless of working directory, so this sweep sees the live runs of
 * sibling instances — including ones started from another worktree, which
 * the cwd-relative dataDir sweep cannot even see. Deleting those wiped a
 * running agent's `/workspace` mid-run.
 *
 * The uid filter avoids two problems on shared hosts:
 *   - Reaping a workspace owned by another platform instance (running
 *     as a different uid) — `rm` would silently fail with EPERM, but
 *     the noisy "skip" path would otherwise log dozens of unrelated
 *     directories per boot.
 *   - Counting other-uid dirs in the cleanup report, inflating the
 *     reclaimed total with directories we never touched.
 */
async function reapOrphanWorkspaceDirs(): Promise<number> {
  let entries: string[];
  try {
    entries = (await readdir(tmpdir())) as unknown as string[];
  } catch {
    return 0;
  }
  const myUid = process.getuid?.() ?? -1;
  let count = 0;
  for (const name of entries) {
    if (!name.startsWith(WORKSPACE_DIR_PREFIX)) continue;
    const path = join(tmpdir(), name);
    try {
      if (myUid >= 0) {
        const st = await stat(path);
        if (st.uid !== myUid) continue;
      }
      const runId = name.slice(WORKSPACE_DIR_PREFIX.length);
      if (await ownerIsAlive(runId)) {
        logger.info("Preserved workspace of a live sibling instance", { workspace: name });
        continue;
      }
      // Before the workspace: once it is gone nothing names the run any more.
      await Promise.allSettled(removeTmpDirs(runId));
      await rm(path, { recursive: true, force: true });
      count++;
    } catch {
      // Permission/stat errors — silently skip.
    }
  }
  return count;
}

type BunProcess = ReturnType<typeof Bun.spawn>;

interface ProcessHandle {
  proc: BunProcess | null;
  role: string;
  runId: string;
  workDir?: string;
  stdoutPath?: string;
  /**
   * Last N lines of drained stderr. Read by `streamLogs()` on exit so an
   * agent that dies before producing any stdout still surfaces a reason
   * upstream (the platform's `pi.ts` error log only reads stdout).
   */
  stderrTail?: string[];
  stopRequested?: boolean;
}

interface PendingSpec {
  entrypoint: string;
  workDir: string;
  env: Record<string, string>;
}

/**
 * Names of system env vars a spawned workload legitimately needs to execute
 * (binary resolution, locale, tmp dir). Everything else in the platform's
 * `process.env` — `CONNECTION_ENCRYPTION_KEY`, `BETTER_AUTH_SECRET`,
 * `DATABASE_URL`, `REDIS_URL`, S3/AWS creds, … — is a platform secret that must
 * NOT be inherited by the (untrusted, in the case of AFPS agents) subprocess.
 * This mirrors the Docker path, which passes ONLY `spec.env`. Allowlist, never
 * denylist: a new secret env var added later stays excluded by default.
 */
const SYSTEM_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "PWD",
  "HOSTNAME",
]);

/** Prefixes of system/runtime env vars that are safe to inherit (locale + Bun). */
const SYSTEM_ENV_PREFIXES = ["LC_", "BUN_", "XDG_"];

/**
 * Proxy variables the sidecar must not inherit from the host. Bun's `fetch` applies a startup
 * `HTTP(S)_PROXY` / `ALL_PROXY` even over an explicit `proxy` option and sends a `NO_PROXY` host
 * direct, so either would route `api_call` around the instance's route; `PROXY_URL` reaches the
 * sidecar from the launch spec alone (`applySpecToSidecarEnv`).
 */
const HOST_PROXY_ENV_KEYS = new Set(
  ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((k) => [k, k.toLowerCase()]),
);

/** The host environment a spawn derives its env from: `process.env` outside tests. */
type HostEnv = Record<string, string | undefined>;

/**
 * The host env (undefined values dropped) minus {@link HOST_PROXY_ENV_KEYS} and `PROXY_URL`.
 * Used ONLY for the trusted sidecar spawn — the sidecar is the credential-isolating proxy, not
 * untrusted agent code. The untrusted agent workload uses {@link systemBaselineEnv}.
 */
function cleanProcessEnv(source: HostEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || k === "PROXY_URL" || HOST_PROXY_ENV_KEYS.has(k)) continue;
    env[k] = v;
  }
  return env;
}

/**
 * Build a NON-SECRET system env baseline from the host env. Only names on the
 * allowlist (or carrying a safe prefix) survive; platform secrets are dropped.
 * The workload's real configuration arrives via `spec.env`, exactly like the
 * Docker orchestrator.
 */
function systemBaselineEnv(source: HostEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (SYSTEM_ENV_ALLOWLIST.has(k) || SYSTEM_ENV_PREFIXES.some((p) => k.startsWith(p))) {
      env[k] = v;
    }
  }
  return env;
}

/** A run's two host ports: the sidecar's HTTP surface and the agent's forward proxy. */
interface SidecarPorts {
  sidecar: number;
  forwardProxy: number;
}

export class ProcessOrchestrator implements RunOrchestrator {
  readonly sidecarExitsIndependently = true;
  private processes = new Map<string, ProcessHandle>();
  private sidecarPorts = new Map<string, SidecarPorts>();
  private pendingSpecs = new Map<string, PendingSpec>();

  /**
   * `hostEnv` lets a test hand the orchestrator a fake host env (host proxy variables included)
   * without writing it to `process.env`: Bun's `fetch` reads its proxy configuration from
   * `process.env` at first use and keeps it for the process, so a test that set `HTTP_PROXY`
   * there rerouted every later test file's local HTTP calls. The default is the live
   * `process.env` object itself, read at each spawn as before.
   */
  constructor(private readonly hostEnv: HostEnv = process.env) {}

  async initialize(): Promise<void> {
    await mkdir(dataDir, { recursive: true });
    logger.warn(
      "Running in PROCESS mode — agents execute without container isolation. " +
        "Use only with trusted agents in development or self-hosted environments.",
    );
  }

  async shutdown(): Promise<void> {
    const handles = [...this.processes.entries()];
    await Promise.all(
      handles.map(async ([_id, handle]) => {
        if (handle.proc) {
          handle.stopRequested = true;
          try {
            handle.proc.kill("SIGTERM");
            const exited = await Promise.race([
              handle.proc.exited.then(() => true),
              new Promise<false>((r) => setTimeout(() => r(false), 5000)),
            ]);
            if (!exited) handle.proc.kill("SIGKILL");
          } catch {
            // Already dead
          }
        }
        await this.removePidfile(handle.runId, handle.role);
      }),
    );
    this.processes.clear();
    this.pendingSpecs.clear();
    this.sidecarPorts.clear();
  }

  async ensureImages(_images: string[]): Promise<void> {
    // No-op — no images needed in process mode
  }

  /**
   * Reconcile orphans left over from a previous platform process.
   *
   * Mode `process` has no Docker label to scan, so every spawn writes a pidfile
   * inside its boundary directory (`./data/runs/<runId>/<role>.pid`). At boot,
   * every subdirectory of `dataDir` is by definition orphaned — boot.ts has
   * already marked any in-progress runs as failed before we run, and the new
   * platform process holds no in-memory handles yet. We SIGKILL each pid that
   * is still alive and rm -rf the boundary directory.
   *
   * Best-effort throughout: an unreadable pidfile or a permission error never
   * blocks startup. Idempotent — calling twice in a row returns zeros on the
   * second call.
   */
  async cleanupOrphans(): Promise<CleanupReport> {
    let workloads = 0;
    let isolationBoundaries = 0;

    let entries: string[];
    try {
      entries = (await readdir(dataDir)) as unknown as string[];
    } catch {
      // Even when dataDir is missing entirely, sweep tmpdir for
      // orphan workspace dirs from crashed runs — they live outside
      // dataDir so the absence of dataDir doesn't imply absence of
      // leaked workspaces.
      const workspaces = await reapOrphanWorkspaceDirs();
      return { workloads: 0, isolationBoundaries: 0, workspaces };
    }

    for (const name of entries) {
      const dir = join(dataDir, name);
      // `name` is the runId — see createIsolationBoundary. A boundary whose
      // owning platform process is still alive belongs to a sibling instance
      // started from this same working directory (two `bun run dev`, or a
      // redeploy overlapping the old process). SIGKILLing its workloads and
      // deleting its boundary killed live runs at every sibling boot.
      // Our own residue always fails this check: a crashed platform's pid is
      // dead, which is exactly what makes its runs reclaimable.
      if (await ownerIsAlive(name)) {
        logger.info("Preserved run boundary of a live sibling instance", { runId: name });
        continue;
      }
      const files = ((await readdir(dir).catch(() => [])) as unknown as string[]) ?? [];
      for (const f of files) {
        if (!f.endsWith(".pid")) continue;
        const text = await Bun.file(join(dir, f))
          .text()
          .catch(() => "");
        const pid = Number(text.trim());
        if (!Number.isFinite(pid) || pid <= 0) continue;
        try {
          process.kill(pid, 0);
        } catch {
          // Already dead — nothing to kill, but the pidfile still counts as a
          // recovered orphan boundary (handled by the rm -rf below).
          continue;
        }
        try {
          // The owner is gone but its workload outlived it: a `kill -9` of the
          // platform orphans the agent subprocess, which keeps running (and
          // burning tokens) with nobody supervising it. This sweep is its only
          // reaper — the DB pass finds no in-memory handle after a restart.
          process.kill(pid, "SIGKILL");
          workloads++;
        } catch {
          // Race: died between the probe and the kill.
        }
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      isolationBoundaries++;
    }

    const workspaces = await reapOrphanWorkspaceDirs();
    return { workloads, isolationBoundaries, workspaces };
  }

  async createIsolationBoundary(runId: string): Promise<IsolationBoundary> {
    const dir = join(dataDir, runId);
    // Create both the pidfile boundary dir and the shared workspace
    // dir in parallel — independent fs operations, no ordering
    // constraint. Workspace lives under os.tmpdir() rather than
    // dataDir so a host-side `rm -rf data/` doesn't accidentally
    // wipe the workspace for an active run.
    //
    // The sidecar's two ports are allocated HERE (not in createSidecar) so
    // the boundary can expose agent-visible sidecar endpoints before the
    // sidecar exists. This also removes the former createSidecar ↔
    // createWorkload ordering hazard: both are launched in a Promise.all
    // by pi.ts, and the old lazy allocation meant the agent env could be
    // built before the ports were known.
    const workspacePath = workspaceDirFor(runId);
    const [ports] = await Promise.all([
      this.findAvailablePorts(),
      mkdir(dir, { recursive: true }),
      // 0o700: the workspace sits under the shared `os.tmpdir()` and
      // holds the agent's run inputs/outputs — keep it readable only by
      // the platform uid, not world-readable to other local users.
      //
      // The ownership marker is written immediately after the mkdir, not
      // raced against it: a boundary that exists without a marker reads as
      // reclaimable residue to every sibling's boot sweep.
      mkdir(workspacePath, { recursive: true, mode: 0o700 }).then(() =>
        Bun.write(ownerMarkerPathFor(runId), String(process.pid)),
      ),
      // Not recursive: a path that already exists, a planted symlink included,
      // fails the launch instead of becoming a workload's `TMPDIR`.
      // `mkdir` applies the umask to its mode; `chmod` does not.
      Promise.all(
        WORKLOAD_TMP_DIRS.map(async ({ role, mode }) => {
          const tmp = tmpDirFor(runId, role);
          await mkdir(tmp, { mode });
          await chmod(tmp, mode);
        }),
      ),
    ]);
    this.sidecarPorts.set(runId, ports);
    return {
      id: dir,
      name: `process-${runId}`,
      workspace: { kind: "directory", path: workspacePath },
      sidecarEndpoints: {
        sidecarUrl: `http://localhost:${ports.sidecar}`,
        llmProxyUrl: `http://localhost:${ports.sidecar}/llm`,
        forwardProxyUrl: `http://localhost:${ports.forwardProxy}`,
        noProxy: "localhost,127.0.0.1",
      },
    };
  }

  async removeIsolationBoundary(boundary: IsolationBoundary): Promise<void> {
    // Port allocation is boundary-scoped (see createIsolationBoundary) —
    // release it here so a run whose sidecar never started (a failed launch)
    // doesn't leak one map entry per run.
    const runId = boundary.name.replace(/^process-/, "");
    this.sidecarPorts.delete(runId);
    // Race the removals — independent paths, so a stuck one blocks none of the
    // others. Each failure is reported: the boot sweep finds a run's `TMPDIR`s
    // through its workspace, so one left behind here is not found again.
    const removals = await Promise.allSettled([
      rm(boundary.id, { recursive: true, force: true }),
      boundary.workspace.kind === "directory"
        ? rm(boundary.workspace.path, { recursive: true, force: true })
        : Promise.resolve(),
      ...removeTmpDirs(runId),
    ]);
    for (const removal of removals) {
      if (removal.status === "rejected") {
        logger.warn("Failed to remove a run directory", {
          runId,
          error: getErrorMessage(removal.reason),
        });
      }
    }
  }

  async createSidecar(
    runId: string,
    boundary: IsolationBoundary,
    spec: SidecarLaunchSpec,
  ): Promise<WorkloadHandle> {
    // Allocated by createIsolationBoundary — the boundary's
    // sidecarEndpoints already advertise these ports to the agent env.
    const ports = this.sidecarPorts.get(runId);
    if (!ports) {
      throw new Error(
        `Process orchestrator: no sidecar ports allocated for run ${runId} — ` +
          `createIsolationBoundary must run before createSidecar`,
      );
    }
    const platformApiUrl = await this.resolvePlatformApiUrl();
    const id = `sidecar-${runId}`;

    // No `runId`: RUN_ID only names Docker runner resources, and this topology spawns none.
    const env = buildBaseSidecarEnv({
      spec,
      baseEnv: cleanProcessEnv(this.hostEnv),
      port: String(ports.sidecar),
      forwardProxyPort: String(ports.forwardProxy),
      platformApiUrl,
      workspace: boundary.workspace,
    });
    env.INTEGRATION_RUNTIME_ADAPTER = "process";
    // The agent reaches the sidecar over loopback, and nothing else may: on the host every
    // interface is reachable, and the forward proxy has no runner peers to tell apart here.
    env.LISTEN_HOST = LOOPBACK;
    env.TMPDIR = tmpDirFor(runId, "sidecar");

    // Sidecar stdout goes to a FILE, not a drained pipe, for two reasons:
    //   - connect-runs capture the credential bundle by tailing it via
    //     streamLogs (the APPSTRATE_CONNECT_RESULT sentinel) — a drained
    //     pipe is invisible to streamLogs, so capture would always fail;
    //   - that same sentinel line carries the captured credentials, and
    //     drainStream logger.warn's every line — the bundle must never
    //     reach the platform logs.
    const stdoutPath = join(boundary.id, "sidecar-stdout.log");
    const proc = Bun.spawn(["bun", "run", SIDECAR_ENTRY], {
      env,
      stdout: Bun.file(stdoutPath),
      stderr: "pipe",
    });
    drainStream(proc, `process:${id}`);
    this.processes.set(id, { proc, role: "sidecar", runId, stdoutPath });
    await this.writePidfile(runId, "sidecar", proc.pid);

    // No /health gate — the agent's MCP client retries its handshake against
    // the sidecar's /mcp with AWS full-jitter backoff (50ms→1s, 30s deadline)
    // until the listener is up, as in Docker mode. That keeps an unconditional
    // ~200-500ms warm-path wait (5s on cold starts) off the run hot path.
    logger.info("Sidecar spawned", { runId, ports, pid: proc.pid });

    return { id, runId, role: "sidecar" };
  }

  async createWorkload(spec: WorkloadSpec, boundary: IsolationBoundary): Promise<WorkloadHandle> {
    // The agent's workspace is the per-run shared directory created by
    // createIsolationBoundary so spawned local-server runner subprocesses
    // (which receive WORKSPACE_DIR via the sidecar) read and write the
    // exact same filesystem surface as the agent.
    //
    // No non-agent role reaches this method: sidecars come from
    // `createSidecar` (which hardcodes `role: "sidecar"`), and the sole
    // production caller passes the literal `"agent"`. A non-directory
    // workspace fails loudly: a fallback subdirectory would mean "agent and
    // runners disagree about where the workspace is". (`kind`
    // is a discriminant of the shape this backend itself created, so a
    // mismatch means the boundary came from a different orchestrator.)
    if (boundary.workspace.kind !== "directory") {
      throw new Error(
        `ProcessOrchestrator requires a directory workspace, got "${boundary.workspace.kind}"`,
      );
    }
    const workDir = boundary.workspace.path;
    await mkdir(workDir, { recursive: true });

    const id = `workload-${spec.runId}-${spec.role}`;

    // Sidecar-relative URLs (SIDECAR_URL, MODEL_BASE_URL, HTTP(S)_PROXY,
    // NO_PROXY) arrive in spec.env — pi.ts builds them from the boundary's
    // sidecarEndpoints, so this orchestrator does not patch them in.
    //
    // SECURITY (§6.2): the workload — an AFPS *agent* runs untrusted code here —
    // gets only a NON-SECRET system baseline plus its explicit spec.env, so it
    // never inherits platform secrets (`CONNECTION_ENCRYPTION_KEY`,
    // `BETTER_AUTH_SECRET`, `DATABASE_URL`, …) the way a full `process.env`
    // spread would. This matches the Docker path, which passes only spec.env.
    const env: Record<string, string> = { ...systemBaselineEnv(this.hostEnv), ...spec.env };
    env.WORKSPACE_DIR = resolve(workDir);
    // Set after `spec.env`, like the workspace: the orchestrator owns both paths.
    env.TMPDIR = tmpDirFor(spec.runId, "agent");

    this.pendingSpecs.set(id, { entrypoint: AGENT_ENTRY, workDir, env });
    this.processes.set(id, { proc: null, role: spec.role, runId: spec.runId, workDir });

    return { id, runId: spec.runId, role: spec.role };
  }

  async startWorkload(handle: WorkloadHandle): Promise<void> {
    const pending = this.pendingSpecs.get(handle.id);
    const ph = this.processes.get(handle.id);
    if (!pending || !ph) {
      // The one legitimate miss: `createSidecar` spawns eagerly in this
      // topology (there is no container to start later), so it registers a
      // process entry and NO pending spec. The Docker path defers its sidecar
      // start, which is why callers issue this call at all — here it is a no-op.
      if (ph?.role === "sidecar") return;
      // Anything else is a caller/lifecycle bug, and the silent `return` this
      // replaces hid it: the caller went on to `waitForExit` a process that
      // would never be spawned. Name WHICH half is missing — both gone means an
      // id this orchestrator never created (or already removed), exactly one
      // gone means a half-torn-down record.
      const missing: string[] = [];
      if (!pending) missing.push("pending spec");
      if (!ph) missing.push("process entry");
      throw new Error(
        `Process orchestrator: cannot start workload "${handle.id}" — missing ${missing.join(" + ")}`,
      );
    }

    const stdoutPath = join(pending.workDir, ".stdout.jsonl");

    // This orchestrator plays the runtime launcher's part (`runtime-pi/launcher.ts`)
    // itself: the run-scoped secrets go over stdin, never into the environment.
    // No launcher process in between, so every kill below reaches the agent.
    const { env, payload } = splitSecretEnv(pending.env);
    const proc = Bun.spawn(["bun", "run", pending.entrypoint], {
      cwd: pending.workDir,
      env,
      stdin: "pipe",
      stdout: Bun.file(stdoutPath),
      stderr: "pipe",
    });
    try {
      await proc.stdin.write(payload);
      await proc.stdin.end();
    } catch {
      // The agent died before reading; its exit is reported below like any other.
    }

    const stderrTail: string[] = [];
    ph.stderrTail = stderrTail;
    // The tail feeds the agent-exit error log — see ProcessHandle.stderrTail.
    drainStream(proc, `process:${handle.id}`, { tail: stderrTail });
    ph.proc = proc;
    ph.stdoutPath = stdoutPath;
    this.pendingSpecs.delete(handle.id);
    await this.writePidfile(handle.runId, ph.role, proc.pid);

    // Co-locate stderr with the exit code so a silent crash (zero
    // stdout, drained stderr arriving after the platform's
    // "exited non-zero" log) still surfaces a reason in the same place
    // operators look first. Fire-and-forget — this is a diagnostic-only
    // observer; the actual exit handling stays in pi.ts. `void` is safe here:
    // `Bun.Subprocess.exited` never rejects and the handler only sleeps and logs.
    void proc.exited.then(async (code) => {
      if (code === 0) return;
      // Read before the flush: a stop arriving after a crash must not relabel it.
      const stopped = ph.stopRequested;
      // Give the stderr drain a moment to flush remaining buffered lines
      // (the reader sees `done: true` only after the kernel closes the pipe).
      await new Promise((r) => setTimeout(r, 100));
      const fields = {
        label: handle.id,
        runId: handle.runId,
        role: ph.role,
        exitCode: code,
        stderrTail: stderrTail.slice(-50).join("\n"),
      };
      if (stopped) logger.info("Subprocess stopped", fields);
      else logger.error("Subprocess exited non-zero", fields);
    });
  }

  async stopWorkload(handle: WorkloadHandle): Promise<void> {
    const ph = this.processes.get(handle.id);
    if (!ph?.proc) return;

    ph.stopRequested = true;
    ph.proc.kill("SIGTERM");
    const killed = await Promise.race([
      ph.proc.exited.then(() => true),
      new Promise<false>((r) => setTimeout(() => r(false), SIGTERM_GRACE_SECONDS * 1000)),
    ]);
    if (!killed) ph.proc.kill("SIGKILL");
  }

  async removeWorkload(handle: WorkloadHandle): Promise<void> {
    const ph = this.processes.get(handle.id);
    if (!ph) return;
    ph.stopRequested = true;
    try {
      ph.proc?.kill("SIGKILL");
    } catch {
      // Already dead
    }
    this.processes.delete(handle.id);
    // The pending spec goes with it. `startWorkload` consumes it on the happy
    // path, but a workload removed BEFORE it ever started (every sidecar- or
    // upload-failure teardown in `run-launcher/pi.ts`) never reaches that
    // delete — and the spec holds the agent's full env: RUN_TOKEN, sink secret,
    // model credentials. Nothing else ever evicts this map short of `shutdown`.
    this.pendingSpecs.delete(handle.id);
    if (ph.role === "sidecar") this.sidecarPorts.delete(ph.runId);
    await this.removePidfile(ph.runId, ph.role);
  }

  async waitForExit(handle: WorkloadHandle): Promise<number> {
    const ph = this.processes.get(handle.id);
    if (!ph?.proc) return 1;
    return ph.proc.exited;
  }

  /** Tail the stdout file, yielding complete JSON lines until the process exits. */
  async *streamLogs(handle: WorkloadHandle, signal?: AbortSignal): AsyncGenerator<string> {
    const ph = this.processes.get(handle.id);
    if (!ph?.stdoutPath || !ph?.proc) return;

    let exited = false;
    // Fire-and-forget flag flip read by the tail loop below; `exited` never
    // rejects and the handler cannot throw.
    void ph.proc.exited.then(() => {
      exited = true;
    });
    yield* tailFileLines(ph.stdoutPath, () => exited, signal);
  }

  async stopByRunId(runId: string): Promise<StopResult> {
    let found = false;
    for (const [id, ph] of this.processes) {
      if (ph.runId === runId) {
        found = true;
        await this.stopWorkload({ id, runId, role: ph.role });
      }
    }
    return found ? "stopped" : "not_found";
  }

  /**
   * In process mode agents run as host subprocesses — loopback reaches the
   * platform directly. No Docker bridge, no host alias needed.
   */
  async resolvePlatformApiUrl(): Promise<string> {
    return `http://localhost:${getEnv().PORT}`;
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /**
   * Persist a spawned subprocess's pid in its boundary directory so the next
   * platform boot can reconcile the orphan if this process is killed before
   * cleanup runs (SIGKILL, hot-reload crash, machine reboot).
   *
   * Best-effort: the pidfile is a recovery aid, not a correctness requirement.
   * A failed write only loses the boot-time orphan recovery for one process.
   */
  private async writePidfile(runId: string, role: string, pid: number): Promise<void> {
    try {
      await Bun.write(join(dataDir, runId, `${role}.pid`), String(pid));
    } catch (err) {
      logger.warn("Failed to write sidecar/workload pidfile", {
        runId,
        role,
        error: getErrorMessage(err),
      });
    }
  }

  private async removePidfile(runId: string, role: string): Promise<void> {
    await rm(join(dataDir, runId, `${role}.pid`), { force: true }).catch(() => {});
  }

  private async findAvailablePorts(retries = 5): Promise<SidecarPorts> {
    // Ports already reserved by concurrent run starts (probed at boundary
    // creation but only bound when their sidecar boots): the OS can hand
    // the same ephemeral port out again in that window, so a candidate
    // overlapping a reservation must be rejected here — the loser would
    // otherwise die with EADDRINUSE at sidecar boot.
    const reserved = new Set<number>();
    for (const p of this.sidecarPorts.values()) {
      reserved.add(p.sidecar);
      reserved.add(p.forwardProxy);
    }
    for (let attempt = 0; attempt < retries; attempt++) {
      const ports = await probeTwoFreePorts();
      if (!ports) continue;
      if (reserved.has(ports.sidecar) || reserved.has(ports.forwardProxy)) continue;
      return ports;
    }
    throw new Error("Failed to find available ports after retries");
  }
}

/** The one interface a process-mode sidecar binds, and where its free ports are probed. */
const LOOPBACK = "127.0.0.1";

/**
 * Two free ports, both probes held at once so the OS hands out distinct ones.
 * They need not be adjacent: asking for `port + 1` failed whenever a busy host
 * had it taken, which the finder used to throw on. `null` when a probe fails.
 */
async function probeTwoFreePorts(): Promise<SidecarPorts | null> {
  // Raw TCP listeners, NOT `Bun.serve`: under `bun --hot` (the dev server) a
  // second `Bun.serve()` hot-reloads the first one and returns the SAME
  // server, so both probes reported one port and the sidecar refused to boot
  // with PORT === FORWARD_PROXY_PORT.
  const probes: Bun.TCPSocketListener[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      probes.push(Bun.listen({ hostname: LOOPBACK, port: 0, socket: { data() {} } }));
    }
    const [sidecar = 0, forwardProxy = 0] = probes.map((p) => p.port);
    return sidecar && forwardProxy && sidecar !== forwardProxy ? { sidecar, forwardProxy } : null;
  } catch {
    return null;
  } finally {
    for (const probe of probes) probe.stop(true);
  }
}
