// SPDX-License-Identifier: Apache-2.0

/**
 * Appstrate Firecracker guest supervisor.
 *
 * Runs as root (inherits PID 1's privileges) inside the sandbox's microVM.
 * Responsibilities, in order:
 *
 *   1. Read the launch spec from the read-only config drive (/config).
 *   2. Apply the in-guest firewall that confines the integration runners'
 *      egress to the sidecar and admits only the daemon's relay on the
 *      control port — the microVM-internal counterpart of the Docker
 *      sandbox network.
 *   3. Launch the sidecar as its own unprivileged user (uid 1000); the
 *      sidecar starts each runner under its own pool uid, so no runner can
 *      read the sidecar's environment (credentials), memory or files.
 *   4. Wait for the sidecar to exit (its own lifetime deadline, a crash) or
 *      for a stop (the host's Ctrl-Alt-Del, which this process receives as
 *      SIGINT): a stop is forwarded to the sidecar as SIGTERM, with a grace.
 *   5. Power the VM off — the VMM exits and the host reclaims the sandbox.
 *
 * The isolation boundary the HOST cares about is the hardware VM around the
 * whole sandbox.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, chownSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
// Wire contract shared with the host-side producer (vm-config.ts's
// buildGuestConfig). Type-only: erased by `bun build`.
import type { GuestConfig } from "./guest-config.ts";
import {
  buildGuestFirewallScript,
  GUEST_RUNNER_UIDS,
  GUEST_SIDECAR_UID,
  GUEST_WORKSPACE_GID,
  MMDS_IPV4_ADDRESS,
} from "./firewall.ts";

const SIDECAR_BIN = "/usr/local/bin/sidecar";
/** Setuid wrapper the sidecar uses to spawn each integration runner under its own pool uid. */
const RUNNER_EXEC_WRAPPER = "/usr/local/bin/appstrate-runner-exec";
/**
 * Where the rootfs keeps one Python venv per runner uid, named by the uid (Dockerfile.rootfs). The
 * sidecar puts a `pi` runner on its own: the runner image's `ENV` does not reach an exported
 * filesystem.
 */
const RUNNER_VENVS = "/opt/agent-venvs";
const CONFIG_PATH = "/config/config.json";

/**
 * The sidecar's own directories, never the shared /tmp (where every runner
 * uid can create names):
 *
 *   - HOME, 0700: its working directory, nothing a runner reads.
 *   - TMPDIR, 0711: everything the sidecar creates through `tmpdir()`. A
 *     runner may traverse it but neither list nor create in it; what it
 *     reads there it reads in place by a path it was handed — its bundle
 *     and the run CA (roots the process adapter widens to 0755 on purpose).
 *   - /run/secrets, 0711: where a manifest declares its `delivery.files`
 *     credentials, in a `/run` only root can write. The runner-exec wrapper
 *     gives each file to its runner's uid alone. The directory is the
 *     sidecar's, so no runner can swap a path between the write and that
 *     hand-over.
 */
export const SIDECAR_DIRS = [
  { path: "/run/appstrate-sidecar/home", mode: 0o700 },
  { path: "/run/appstrate-sidecar/tmp", mode: 0o711 },
  { path: "/run/secrets", mode: 0o711 },
] as const;
const [{ path: SIDECAR_HOME }, { path: SIDECAR_TMPDIR }] = SIDECAR_DIRS;

/** Create the sidecar's directories, owned by its uid; their parents stay root's. */
function prepareSidecarDirs(): void {
  for (const { path, mode } of SIDECAR_DIRS) {
    mkdirSync(path, { recursive: true, mode });
    chownSync(path, Number(GUEST_SIDECAR_UID), Number(GUEST_SIDECAR_UID));
    chmodSync(path, mode);
  }
  chmodSync("/run/appstrate-sidecar", 0o711);
}

/**
 * Must exceed `SIDECAR_SIGTERM_GRACE_SECONDS` of `@appstrate/core/sidecar-types` (5 s; the sidecar's
 * 4 s journal drain deadline plus margins), so a drain that is landing is not cut short, and stay
 * below the host's stop grace (`STOP_GRACE_SECONDS`, orchestrator.ts), so the guest powers off before
 * the host kills the VMM. Kept as a literal: the guest bundle is built standalone and does not pull
 * in core; a unit test pins both relations.
 */
export const SIDECAR_STOP_GRACE_MS = 6_000;

function log(msg: string): void {
  process.stdout.write(`[supervisor] ${msg}\n`);
}

/**
 * Fail-closed pre-launch abort: the sandbox powers off without ever
 * starting the sidecar. Typed `never` so callers get compile-time proof
 * that control does not continue.
 */
function fatal(msg: string): never {
  log(`FATAL: ${msg}`);
  powerOff();
}

function readConfig(): GuestConfig {
  const raw: unknown = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  if (typeof raw !== "object" || raw === null) {
    throw new Error("config.json is not an object");
  }
  return raw as GuestConfig;
}

/** Apply the guest egress firewall — see {@link buildGuestFirewallScript}. */
function applyFirewall(exec: RunHostCmd, cfg: GuestConfig): Promise<void> {
  return exec(["nft", "-f", "-"], buildGuestFirewallScript(cfg.network));
}

type RunHostCmd = (cmd: string[], stdin?: string) => Promise<void>;

/** Run a host command to completion; reject on non-zero exit. */
const runHostCmd: RunHostCmd = (cmd, stdin) =>
  new Promise((resolve, reject) => {
    const [bin, ...args] = cmd;
    if (!bin) {
      reject(new Error("empty command"));
      return;
    }
    const proc: ChildProcess = spawn(bin, args, { stdio: ["pipe", "inherit", "inherit"] });
    if (stdin !== undefined && proc.stdin) {
      proc.stdin.write(stdin);
      proc.stdin.end();
    }
    proc.on("error", reject);
    proc.on("exit", (code: number | null) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd.join(" ")} exited ${code}`));
    });
  });

interface Child {
  pid: number;
  exited: Promise<number>;
  signal: (signal: NodeJS.Signals) => void;
}

/**
 * The `setpriv` argv that drops root to `uid` with exactly `groups` as
 * supplementary groups. `setpriv --reuid --regid --groups` drops privileges
 * without a login shell (no PAM, no env scrubbing), so the caller's env
 * reaches the process verbatim. The sidecar is not hardened with
 * no_new_privs: it legitimately execs the setuid runner wrapper to drop
 * each integration runner to its own pool uid.
 *
 * `ambientCaps` keeps capabilities across the uid change: setpriv sets
 * PR_SET_KEEPCAPS itself, raises them in the inheritable then the ambient
 * set, and the kernel carries ambient caps over the (non-setuid) exec.
 */
export function setprivArgs(
  uid: string,
  groups: readonly string[],
  ambientCaps: readonly string[],
): string[] {
  const privArgs = ["--reuid", uid, "--regid", uid];
  privArgs.push(...(groups.length ? ["--groups", groups.join(",")] : ["--clear-groups"]));
  if (ambientCaps.length) {
    // setpriv takes a comma list with a sign on each entry: +a,+b.
    const caps = ambientCaps.map((cap) => `+${cap}`).join(",");
    privArgs.push("--inh-caps", caps, "--ambient-caps", caps);
  }
  return privArgs;
}

/**
 * The sidecar's process: its uid, its groups, its capabilities and its env.
 * Pure, so the guest's one role is pinned by a unit test.
 *
 *   - uid 1000, its own private group, plus `workspace` (1003): its
 *     workspace gateway serves /workspace.
 *   - net_bind_service: the runners' transparent plane (DNS responder on
 *     127.0.0.1:53, SNI/Host splicers on :443/:80) sits on low ports only
 *     the sidecar may hold, so no runner can squat them.
 *   - kill: lets the sidecar SIGTERM/SIGKILL a runner process on its pool
 *     uid at teardown, which uid 1000 could not otherwise signal. It does
 *     not reach descendants the runner forked; their uid stays attributed
 *     to the same integration until the sandbox ends, so they gain nothing.
 *     The runners never hold either capability, in any set: the kernel
 *     clears the ambient set on the exec of the setuid wrapper, its setuid
 *     to the pool uid clears permitted and effective, and the wrapper
 *     clears the inheritable set before its exec.
 *   - env: the launch env, plus the wrapper path and the runner uid pool
 *     (they ride the env, not the adapter's own config: the process
 *     adapter is shared with host process-mode, where runners stay plain
 *     children of the sidecar), and its private HOME and TMPDIR
 *     ({@link SIDECAR_DIRS}).
 */
export function sidecarLaunch(cfg: GuestConfig): {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
} {
  return {
    argv: [
      "setpriv",
      ...setprivArgs(GUEST_SIDECAR_UID, [GUEST_WORKSPACE_GID], ["net_bind_service", "kill"]),
      "--",
      SIDECAR_BIN,
    ],
    env: {
      ...cfg.sidecar.env,
      APPSTRATE_RUNNER_EXEC: RUNNER_EXEC_WRAPPER,
      APPSTRATE_RUNNER_UIDS: GUEST_RUNNER_UIDS,
      APPSTRATE_RUNNER_VENVS: RUNNER_VENVS,
      HOME: SIDECAR_HOME,
      TMPDIR: SIDECAR_TMPDIR,
    },
    cwd: SIDECAR_HOME,
  };
}

/** Start `argv` (already a `setpriv …` drop) with `env`. */
function spawnChild(argv: string[], env: Record<string, string>, cwd: string): Child {
  const [bin, ...args] = argv;
  const proc: ChildProcess = spawn(bin as string, args, {
    cwd,
    // The platform-built env map doesn't carry PATH; inherit the guest's
    // (set by init) so the sidecar's children can resolve bun/python/etc.
    env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", ...env },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const exited = new Promise<number>((resolve) => {
    // POSIX 128+n signal exit codes, mirroring what the docker adapter
    // reports for the same death (Docker's ExitCode follows this
    // convention). Preserving the signal number (vs flattening every
    // signal to 137) keeps a SIGSEGV crash from being misdiagnosed as an
    // OOM kill in the run's user-facing error. `os.constants.signals`
    // supplies the name→number map; the ?? 9 fallback yields 137 (SIGKILL).
    proc.on("exit", (code: number | null, signal: NodeJS.Signals | null) =>
      resolve(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 9) : 1)),
    );
    proc.on("error", (err: Error) => {
      log(`spawn error for ${argv[0]}: ${err.message}`);
      resolve(126);
    });
  });
  return { pid: proc.pid ?? -1, exited, signal: (signal) => proc.kill(signal) };
}

/** MMDS V2 store shape — the broker payload the daemon PUT (snake_case wire). */
interface MmdsStore {
  sidecar_env?: Record<string, string>;
}

/**
 * Credential broker (GuestConfig.credentials.source === "mmds"): the
 * sandbox's secret keys are NOT on the config drive — fetch them from the
 * Firecracker MMDS store and merge them over the drive-provided env map
 * (MMDS wins on key collision). The daemon PUTs the store just after boot,
 * so a bounded retry (~20s) absorbs the race where the guest wins it. On
 * final failure this FAIL-CLOSES the sandbox — a sidecar without its
 * credentials would silently misbehave.
 */
async function fetchAndMergeMmdsCredentials(cfg: GuestConfig): Promise<void> {
  // Explicit link-local /32 route out eth0 — robust against ARP/gateway
  // edge cases for the metadata address. Idempotent-ish; ignore "exists".
  await runHostCmd(["ip", "route", "add", `${MMDS_IPV4_ADDRESS}/32`, "dev", "eth0"]).catch(
    () => {},
  );

  const deadline = Date.now() + 20_000;
  let attempt = 0;
  let lastErr = "";
  while (Date.now() < deadline) {
    attempt++;
    try {
      const store = await fetchMmdsStore();
      if (store.sidecar_env) Object.assign(cfg.sidecar.env, store.sidecar_env);
      log(`fetched credentials from MMDS (attempt ${attempt})`);
      return;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await delay(Math.min(1000, 100 * attempt));
  }
  fatal(`MMDS credential fetch failed after ${attempt} attempts: ${lastErr}`);
}

/** One MMDS V2 fetch: PUT a session token, then GET the store root as JSON. */
async function fetchMmdsStore(): Promise<MmdsStore> {
  const tokenRes = await fetch(`http://${MMDS_IPV4_ADDRESS}/latest/api/token`, {
    method: "PUT",
    headers: { "X-metadata-token-ttl-seconds": "60" },
    signal: AbortSignal.timeout(3_000),
  });
  if (!tokenRes.ok) throw new Error(`token PUT HTTP ${tokenRes.status}`);
  const token = (await tokenRes.text()).trim();
  const res = await fetch(`http://${MMDS_IPV4_ADDRESS}/`, {
    headers: { "X-metadata-token": token, Accept: "application/json" },
    signal: AbortSignal.timeout(3_000),
  });
  if (!res.ok) throw new Error(`store GET HTTP ${res.status}`);
  const raw: unknown = await res.json();
  if (typeof raw !== "object" || raw === null) throw new Error("MMDS store is not an object");
  return raw as MmdsStore;
}

/**
 * Route the host's stop to this process: Ctrl-Alt-Del (Firecracker's
 * `SendCtrlAltDel`, the engine's graceful stop on x86) becomes a SIGINT to
 * `cad_pid` instead of an immediate reboot, so the sidecar gets its SIGTERM
 * grace. Best effort: without it a stop still ends the VM (immediate
 * reboot, or the host's SIGKILL after its grace).
 */
function routeStopToSupervisor(): void {
  try {
    writeFileSync("/proc/sys/kernel/cad_pid", String(process.pid));
    writeFileSync("/proc/sys/kernel/ctrl-alt-del", "0");
  } catch (err) {
    log(`stop routing unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  const cfg = readConfig();
  log(`sandbox ${cfg.sandbox_id} starting`);

  // Credential broker: fetch the sandbox's secrets from MMDS BEFORE the
  // firewall goes up (applyFirewall then drops MMDS for every uid). Only the
  // root supervisor runs at this point — no other process exists yet, so the
  // pre-firewall window is never exposed to untrusted code.
  if (cfg.credentials.source === "mmds") {
    await fetchAndMergeMmdsCredentials(cfg);
  }

  await applyFirewall(runHostCmd, cfg).catch((err: Error) => {
    // Fail closed: without the firewall a runner could bypass the sidecar's
    // egress listeners. Refuse to launch rather than run unisolated.
    fatal(`firewall setup failed: ${err.message}`);
  });

  // The config drive carries the whole launch spec — sidecar credentials
  // included. Nothing rereads it after this point: unmount BEFORE any
  // other process exists so no in-guest uid can ever read it back.
  await runHostCmd(["umount", "/config"]).catch((err: Error) => {
    fatal(`could not unmount config drive: ${err.message}`);
  });

  // The umount removes the filesystem view, but the raw /dev/vdb block node
  // survives in devtmpfs — the launch spec would be recoverable via
  // `dd if=/dev/vdb` if the node perms allowed it. Do not rely on devtmpfs
  // defaults (root:disk): ENFORCE root:root 0000 so no other uid can ever
  // open the device. Same fail-closed contract as the umount above.
  try {
    chownSync("/dev/vdb", 0, 0);
    chmodSync("/dev/vdb", 0o000);
  } catch (err) {
    fatal(`could not lock down /dev/vdb: ${err instanceof Error ? err.message : String(err)}`);
  }

  let stopRequested = false;
  routeStopToSupervisor();
  try {
    prepareSidecarDirs();
  } catch (err) {
    fatal(
      `could not prepare the sidecar's directories: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const launch = sidecarLaunch(cfg);
  const sidecar = spawnChild(launch.argv, launch.env, launch.cwd);
  log(`sidecar pid ${sidecar.pid}`);

  const stopSignal = new Promise<void>((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        stopRequested = true;
        resolve();
      });
    }
  });
  await Promise.race([sidecar.exited, stopSignal]);

  if (stopRequested) {
    log("stop requested");
    // SIGTERM first: within the grace the sidecar sends the call journal it
    // still holds, then exits on its own.
    sidecar.signal("SIGTERM");
    const stopped = await Promise.race([
      sidecar.exited.then(() => true),
      delay(SIDECAR_STOP_GRACE_MS).then(() => false),
    ]);
    if (!stopped) {
      sidecar.signal("SIGKILL");
      await Promise.race([sidecar.exited, delay(2000)]);
    }
  } else {
    log(`sidecar exited ${await sidecar.exited}`);
  }
  powerOff();
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function powerOff(): never {
  // Terminate the VMM via the magic SysRq. Arch-specific on purpose:
  //   - aarch64: SysRq "o" (power off) → PSCI SYSTEM_OFF → the VMM exits.
  //   - x86_64: Firecracker emulates no ACPI S5 poweroff, so "o" HALTS
  //     the vCPU without ending the VMM (the host would never see the
  //     sandbox end). A guest reboot ("b"), which Firecracker
  //     deliberately does not implement, terminates the VMM instead —
  //     the canonical x86 Firecracker exit path (with `reboot=k` on the
  //     kernel cmdline).
  const sysrq = process.arch === "x64" ? "b" : "o";
  // Let the serial line discipline drain the last log lines to the UART —
  // even a blocking write(2) returns once the bytes sit in the tty output
  // buffer, not when the VMM has consumed them.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  try {
    writeFileSync("/proc/sysrq-trigger", sysrq);
  } catch {
    // Fall through to reboot(8)/poweroff(8) if sysrq is unavailable.
  }
  try {
    spawn(process.arch === "x64" ? "reboot" : "poweroff", ["-f"], { stdio: "ignore" });
  } catch {
    // Nothing left to try.
  }
  // Block forever — the VM is going down; never return control to init.
  while (true) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
}

// Run only as the guest's entrypoint (`bun run supervisor.js`), never when
// a unit test imports the pure builders above.
if (import.meta.main) {
  main().catch((err) => {
    log(`FATAL: ${err instanceof Error ? err.stack : String(err)}`);
    powerOff();
  });
}
