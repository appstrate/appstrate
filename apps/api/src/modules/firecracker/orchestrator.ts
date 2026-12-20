// SPDX-License-Identifier: Apache-2.0

/**
 * Firecracker sandbox engine — one microVM per sandbox. It runs inside the
 * `appstrate-runner` daemon (runner/daemon.ts), which exposes it to the
 * platform over runner/server.ts.
 *
 * The microVM IS the sandbox: the sidecar and the integration runners it
 * starts execute inside one guest, separated by uid + in-guest nftables
 * rules. There is no agent process: the agent loop runs in the platform and
 * reaches the sidecar's control port through the daemon's relay.
 *
 *   host                             guest (one Firecracker microVM)
 *   ────────────────────────────     ─────────────────────────────────
 *   daemon relay ──────────────────▶ eth0 :8080 sidecar control port
 *   ├─ TAP afc<n> 10.x.y.1/30  ←──── eth0 10.x.y.2/30
 *   └─ nft table appstrate_fc        /sbin/appstrate-init → supervisor
 *      (guest↔host policy)           └─ sidecar  (uid 1000, full egress)
 *                                        └─ runners (pool uids, loopback only)
 *
 * The sidecar spawns integrations with `INTEGRATION_RUNTIME_ADAPTER=process`
 * — each runner a guest subprocess under its own pool uid — while the HOST
 * keeps a hardware virtualization boundary around the whole sandbox.
 *
 * Requirements (checked at initialize): Linux, /dev/kvm, the firecracker
 * binary, the kernel/rootfs artifacts produced by
 * `apps/api/src/modules/firecracker/scripts/` (see docs/architecture/FIRECRACKER.md),
 * and — with FIRECRACKER_JAILER=on, the production default — root plus
 * the upstream `jailer` binary (same release as firecracker). Each VMM
 * then runs chrooted under an unprivileged per-VM uid with cgroup
 * bounds (see jail.ts); FIRECRACKER_JAILER=off is the unprivileged dev
 * escape hatch (direct spawn, loudly warned).
 *
 * Config delivery: the sidecar env travels on a read-only ext4 "config
 * drive" attached as the VM's second block device — never on the kernel
 * command line — and with the MMDS broker (default) its secret keys are
 * served in-memory instead (credential-split.ts). The drive file lives
 * under FIRECRACKER_DATA_DIR (mode 0600) for the lifetime of the sandbox;
 * point that directory at a tmpfs to keep secrets off persistent disk.
 */

import {
  access,
  chmod,
  chown,
  mkdir,
  readlink,
  rm,
  rmdir,
  readdir,
  open as fsOpen,
  stat,
  writeFile,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { getFirecrackerEnv, jailUidRange } from "./runner/host-env.ts";
import { parsePlatformApiUrl } from "./runner/platform-url.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import { pickOperatorSidecarEnv } from "@appstrate/runner-pi";
import type { SandboxStartSpec } from "@appstrate/core/platform-types";
import type { SidecarLaunchSpec } from "@appstrate/core/sidecar-types";
import { logger } from "./runner/logger.ts";
import { buildBaseSidecarEnv } from "../../services/orchestrator/sidecar-env.ts";
import { SIGTERM_GRACE_SECONDS } from "../../services/orchestrator/constants.ts";
import { drainStream, spawnCollect } from "../../services/orchestrator/subprocess-util.ts";
import { SubnetAllocator, platformAliasIp, type RunSubnet } from "./subnet.ts";
import {
  createHostExec,
  createTap,
  deleteTap,
  listTapDevices,
  hostHasIpv6Stack,
  setupHostNetwork,
  teardownHostNetwork,
  type GuestPlatformEndpoint,
  type HostExec,
} from "./host-net.ts";
import { buildGuestConfig, buildKernelBootArgs, buildVmConfig, vmSizing } from "./vm-config.ts";
import { GUEST_CONTROL_PORT, GUEST_WORKSPACE_PATH } from "./guest/firewall.ts";
import {
  mmdsPayloadBytes,
  splitCredentials,
  MMDS_SAFETY_MARGIN_BYTES,
  MMDS_STORE_LIMIT_BYTES,
  type MmdsPayload,
} from "./credential-split.ts";
import { SandboxExistsError, SANDBOX_ID_RE } from "./runner/protocol.ts";
import {
  assertJailerVersionParity,
  buildJailerArgv,
  computeJailPaths,
  defaultJailFs,
  fcExecName,
  jailChrootBase,
  placeChrootSecret,
  prepareChrootArtifacts,
  removeJailDir,
  writeChrootVmConfig,
  CHROOT_CONFIG_DRIVE_PATH,
  CHROOT_KERNEL_PATH,
  CHROOT_ROOTFS_PATH,
  JAIL_MEMORY_SLACK_MIB,
  JAIL_PARENT_CGROUP,
  JAIL_PIDS_MAX,
  type JailFs,
  type JailPaths,
} from "./jail.ts";
import type { FirecrackerEnv } from "./runner/host-env.ts";

/**
 * Console tail retained at teardown (phase 4). The run workspace — and
 * with it `console.log` — is deleted when the VM is torn down; the last
 * slice is copied to the archive first so a failed run stays debuggable.
 */
const CONSOLE_ARCHIVE_BYTES = 256 * 1024;
/** Most recent archived consoles kept — older ones are pruned at teardown. */
const CONSOLE_ARCHIVE_MAX_FILES = 100;

/** How often the exit reaper sweeps {@link FirecrackerOrchestrator.vms} (ms). */
const EXIT_REAPER_INTERVAL_MS = 60_000;
/**
 * How long a shutdown waits for the starts in flight to settle before
 * tearing their records down anyway. A start in flight aborts at its next
 * check once marked; only a host command that hangs holds it longer.
 */
const SHUTDOWN_START_WAIT_MS = 30_000;

/**
 * Attempts for transiently-failing teardown host ops (TAP delete, cgroup
 * rmdir). Kept small: the only legitimate transient is the kernel still
 * releasing a just-killed VMM's resources, which clears in milliseconds —
 * anything that survives the retries is left for the boot sweep.
 */
const CLEANUP_RETRY_ATTEMPTS = 3;

/** ENOENT narrowing for teardown paths — "already gone" is done, not a retry. */
function isMissingFsEntry(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}
/**
 * How long a stop waits for the guest to power off before killing the VMM.
 * The guest supervisor gives the sidecar its SIGTERM grace
 * (`SIDECAR_STOP_GRACE_MS`, guest/supervisor.ts — above the platform's
 * {@link SIGTERM_GRACE_SECONDS}) and then powers off; this outlasts both.
 */
export const STOP_GRACE_SECONDS = SIGTERM_GRACE_SECONDS + 3;

/**
 * How long an exited VMM's record may linger before the periodic reaper
 * reclaims it. A live platform stops its sandboxes by id (and its orphan
 * pass reaps exited ones at once, `POST /v1/sandboxes/reap`), so a record
 * past this bound belongs to a platform that died mid-run.
 */
const EXIT_REAP_AFTER_MS = 5 * 60_000;
/** The longest delay one `setTimeout` holds; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Why a sandbox's microVM was destroyed, logged on every teardown so there
 * is never a silent path from "booted" to "gone":
 *   - `stopped`       — the platform stopped the sandbox by id
 *   - `start-failed`  — the start failed half-way; what it built is removed
 *   - `orphan-sweep`  — boot-time reclamation of a crashed predecessor
 *   - `shutdown`      — the daemon itself is stopping
 *   - `crash`         — the VMM exited abnormally without an intentional stop
 *   - `reaper`        — the VMM exited (the guest powered off once its
 *                       sidecar ended) and nobody stopped the sandbox yet
 *   - `max-lifetime`  — the guest outlived the start spec's host-side
 *                       lifetime ceiling — the last-resort kill for a
 *                       platform↔daemon partition
 */
type TeardownReason =
  "stopped" | "start-failed" | "orphan-sweep" | "shutdown" | "crash" | "reaper" | "max-lifetime";
/**
 * Minimum firecracker binary version. 1.16 is what the docs require, and
 * anything below 1.15.1 is exposed to CVE-2026-5747 (virtio-pci OOB
 * write, guest-root → potential host code execution) — enforce the floor
 * instead of merely documenting it. The floor also covers CVE-2026-1386
 * (jailer symlink following → arbitrary host file overwrite, fixed
 * upstream in 1.13.2 / 1.14.1) — any ≥1.16 release contains that fix.
 */
const MIN_FIRECRACKER = { major: 1, minor: 16 };

/**
 * Platform HTTP port paired with the host lo alias — the port guests
 * reach the platform endpoint on when no `platformApiUrl` is supplied.
 * The daemon always supplies one, so this path only serves the dev smoke
 * harness (scripts/dev/smoke.ts binds its platform stub on the lo alias
 * at this port). Read straight from the environment (default 3000) so
 * this class — the daemon's engine and the smoke harness's driver —
 * never pulls the full platform env schema (`@appstrate/env`).
 */
function loAliasPlatformPort(): number {
  return Number(process.env.PORT ?? 3000);
}

type BunProcess = ReturnType<typeof Bun.spawn>;

/**
 * Overwrite the MMDS payload's secret values in place after a successful
 * PUT — the store now lives in the VMM, so the daemon should not keep a
 * copy on its heap any longer than necessary.
 */
function scrubMmdsPayload(payload: MmdsPayload): void {
  for (const key of Object.keys(payload.sidecar_env)) payload.sidecar_env[key] = "";
}

/** A run size as the VM is sized from it: positive safe integers, or nothing. */
function checkedResources(
  resources: SandboxStartSpec["resources"],
): { memoryBytes: number; nanoCpus: number } | null {
  if (resources === null) return null;
  const { memoryBytes, nanoCpus } = resources;
  for (const [name, value] of [
    ["memoryBytes", memoryBytes],
    ["nanoCpus", nanoCpus],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Invalid sandbox resources: ${name} must be a positive safe integer.`);
    }
  }
  return { memoryBytes, nanoCpus };
}

interface VmRecord {
  runId: string;
  subnet: RunSubnet;
  runDir: string;
  consolePath: string;
  apiSocketPath: string;
  proc: BunProcess | null;
  /** Set once a stop initiated a teardown — suppresses crash logs, cancels a boot in flight. */
  stopping: boolean;
  /**
   * Aborted when the sandbox stops, at teardown or at the lifetime kill:
   * cuts every control stream the relay holds open to it (a killed guest
   * sends no FIN).
   */
  streams: AbortController;
  /** Console-size watchdog (FIRECRACKER_MAX_CONSOLE_BYTES enforcement). */
  consoleWatch?: ReturnType<typeof setInterval>;
  /** `Date.now()` at VMM spawn — teardown uptime. */
  bootedAt?: number;
  /**
   * `Date.now()` at VMM exit (stamped by the exit observer). The reaper
   * destroys records that carry this — at once on `reapExited()`, past
   * {@link EXIT_REAP_AFTER_MS} on its periodic pass.
   */
  exitedAt?: number;
  /**
   * Hard host-side lifetime ceiling (SandboxStartSpec.maxLifetimeSeconds) —
   * armed at spawn, cleared by destroyVm. Fires only when the platform's
   * own timeout could not reach the sandbox (platform death/partition).
   */
  lifetimeTimer?: ReturnType<typeof setTimeout>;
  /**
   * Overrides the teardown reason a caller passes to destroyVm — stamped
   * by kill paths that know WHY the VM is going away (lifetime, console
   * cap) before the generic cleanup runs.
   */
  teardownReason?: TeardownReason;
  /** Jailer confinement layout — set when FIRECRACKER_JAILER=on. */
  jail?: JailPaths;
  /**
   * The single in-flight teardown for this record (see
   * {@link FirecrackerOrchestrator.destroyVm}) — set on the first destroy
   * request, shared by every concurrent/subsequent one so the subnet
   * index, TAP device and `vms` entry are released exactly once.
   */
  teardown?: Promise<void>;
}

/** Per-run state persisted for the boot-time orphan sweep. */
interface RunStateFile {
  runId: string;
  tapDevice: string;
  pid?: number;
  /** VMM API socket path — pid-identity anchor for the orphan sweep. */
  apiSocketPath?: string;
  /**
   * Jailer fields (FIRECRACKER_JAILER=on). Inside the chroot every VMM
   * shares the SAME argv ("firecracker --api-sock /run/firecracker.socket
   * …"), so the argv-based identity above cannot discriminate jailed
   * runs — the sweep matches on the recorded chroot (/proc/<pid>/root)
   * or the reserved per-VM uid instead. Absent on state files written
   * by older daemons or with the jailer off (argv identity still used).
   */
  jailId?: string;
  jailUid?: number;
  chrootPath?: string;
}

export interface FirecrackerOrchestratorDeps {
  /** Privileged host-command executor (ip/nft/sysctl). Injectable for tests. */
  hostExec?: HostExec;
  /**
   * Remote platform API URL: the orchestrator runs inside
   * the appstrate-runner daemon on a KVM host while the platform API
   * lives elsewhere (e.g. a Docker container on the same machine). Must
   * be `http(s)://<IPv4>[:port]` — guests have no DNS resolver, so a
   * hostname would never resolve in-guest (validated fail-fast in the
   * constructor). When set: the sidecar is given it verbatim as its
   * platform URL (no lo-alias/PORT computation), the guest config targets its ip:port,
   * the host firewall unconditionally accepts guest→ip:port, and the lo
   * alias is neither bound nor accepted (see host-net.ts
   * `GuestPlatformEndpoint`). The daemon always sets it; absent = dev
   * smoke-harness topology (scripts/dev/smoke.ts serves a platform stub on
   * the host lo alias).
   */
  platformApiUrl?: string;
  /**
   * Single MMDS PUT (credential broker) — writes the payload to the VMM's
   * in-memory data store over its unix API socket. Injectable so unit
   * tests can pin the broker contract (payload PUT'd, failure fail-closes
   * the run) without a live VMM. Production is {@link defaultMmdsPut}.
   */
  mmdsPut?: (apiSocketPath: string, payload: MmdsPayload) => Promise<void>;
  /**
   * Ctrl-Alt-Del→SIGKILL grace on stop, in seconds. Injectable for unit
   * tests ONLY — the D-state guard tests drive it to 0 so they assert the
   * bounded-reap path in milliseconds instead of waiting out the real grace.
   * Production always takes {@link STOP_GRACE_SECONDS}.
   */
  sigtermGraceSeconds?: number;
  /**
   * Whether the host kernel has an IPv6 stack, asked once by initialize().
   * Injectable so unit tests drive both answers; production is
   * {@link hostHasIpv6Stack}.
   */
  hostHasIpv6?: () => Promise<boolean>;
}

/** What the boot-time sweep of a crashed predecessor reclaimed. */
export interface HostSweepReport {
  /** Leftover VMM processes killed. */
  vmms: number;
  /** Leftover sandbox directories (TAP, jail, run dir) reclaimed. */
  sandboxes: number;
}

export class FirecrackerOrchestrator {
  private readonly hostExec: HostExec;
  private readonly allocator: SubnetAllocator;
  private readonly vms = new Map<string, VmRecord>();

  /** Verbatim deps.platformApiUrl — given to the sidecar as-is. */
  private readonly platformApiUrlOverride: string | undefined;
  /** Parsed override — the ip:port guests must always be allowed to reach. */
  private readonly platformForward: { ip: string; port: number } | undefined;

  /**
   * Deterministic per-data-dir 0700 directory holding the VMM API sockets
   * (see ensureSocketDir / socketRoot). Created lazily; promise-cached so
   * two concurrent boundary creations never race to mkdir it.
   */
  private socketDirPromise: Promise<string> | null = null;

  /**
   * Sandbox ids whose allocation is currently in flight (added
   * synchronously before the first await of startSandbox, removed once the
   * record is in {@link vms} or rolled back). Together with {@link vms}
   * this is the one-sandbox-per-id guard: a duplicate/replayed start —
   * including one racing the original — is rejected atomically instead of
   * allocating a second TAP + subnet index for the same id. Its size is
   * also the in-flight count {@link activeSlots} adds to `vms.size` so the
   * concurrency cap is race-free across the awaits between the admission
   * gate and `vms.set`.
   */
  private readonly creatingSandboxes = new Set<string>();

  /**
   * Starts in flight, by id, from the call until it settled either way.
   * A stop of such an id marks it and waits for `settled` before tearing
   * down, so the teardown never runs beside the start's own steps.
   */
  private readonly startsInFlight = new Map<
    string,
    { settled: Promise<void>; stopRequested: boolean }
  >();

  /**
   * Base backoff between teardown-cleanup retries, doubling per attempt
   * (see retryCleanup). Instance field so tests can shrink it — same
   * precedent as {@link vmmReapTimeoutMs}.
   */
  private cleanupRetryBaseMs = 200;

  /** Host-lock pidfile path once acquired (see acquireHostLock). */
  private hostLockPath: string | null = null;

  /** Chroot-prep fs ops — node:fs/promises ({@link defaultJailFs}). */
  private readonly jailFs: JailFs = defaultJailFs;

  /** Single MMDS PUT (credential broker) — see deps.mmdsPut / defaultMmdsPut. */
  private readonly mmdsPut: (apiSocketPath: string, payload: MmdsPayload) => Promise<void>;

  /** FIRECRACKER_BIN resolved to an absolute path (jailer `--exec-file`). */
  private fcBinResolved: string | null = null;

  /** FIRECRACKER_JAILER_BIN resolved to an absolute path (spawned argv[0]). */
  private jailerBinResolved: string | null = null;

  /**
   * Bound on the post-SIGKILL `proc.exited` wait (see killVm): a VMM
   * wedged in D-state (broken KVM ioctl) never reaps, and an unbounded
   * await would hang cancel/teardown/shutdown behind it. Instance field
   * so tests can shrink it (Reflect precedent).
   */
  private vmmReapTimeoutMs = 10_000;

  /**
   * How often the per-VM watchdog stats the console log (ms). Instance
   * field so tests can shrink it — same precedent.
   */
  private consoleWatchIntervalMs = 10_000;

  /**
   * Fail-closed gate: a sandbox must NEVER start without the host
   * firewall — startSandbox refuses until initialize() succeeded.
   */
  private initialized = false;

  /** Set by shutdown(): no start begins once the engine is going away. */
  private shuttingDown = false;

  /** See {@link FirecrackerOrchestratorDeps.hostHasIpv6}. */
  private readonly probeHostIpv6: () => Promise<boolean>;

  /**
   * The host kernel has an IPv6 stack, so every TAP disables IPv6 and the
   * ip6 table filters (both fail closed). Set by initialize(); until then
   * nothing starts.
   */
  private hostIpv6 = true;

  /**
   * Periodic exit reaper (started by initialize(), cleared by shutdown()):
   * sweeps {@link vms} for records whose VMM exited long ago and that no
   * platform stopped — see {@link reapExitedVms}.
   */
  private exitReaper?: ReturnType<typeof setInterval>;

  /** See {@link FirecrackerOrchestratorDeps.sigtermGraceSeconds}. */
  private readonly sigtermGraceSeconds: number;

  constructor(deps: FirecrackerOrchestratorDeps = {}) {
    this.hostExec = deps.hostExec ?? createHostExec();
    this.mmdsPut = deps.mmdsPut ?? this.defaultMmdsPut.bind(this);
    this.platformApiUrlOverride = deps.platformApiUrl;
    const parsedForward =
      deps.platformApiUrl === undefined ? undefined : parsePlatformApiUrl(deps.platformApiUrl);
    this.platformForward = parsedForward && { ip: parsedForward.ip, port: parsedForward.port };
    this.sigtermGraceSeconds = deps.sigtermGraceSeconds ?? STOP_GRACE_SECONDS;
    this.probeHostIpv6 = deps.hostHasIpv6 ?? hostHasIpv6Stack;
    this.allocator = new SubnetAllocator(getFirecrackerEnv().FIRECRACKER_SUBNET_CIDR);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async initialize(): Promise<void> {
    const fcEnv = getFirecrackerEnv();
    if (process.platform !== "linux") {
      throw new Error(
        "The Firecracker sandbox backend requires a Linux host with KVM. " +
          "On macOS, develop inside the Lima VM (bun run test:firecracker / apps/api/src/modules/firecracker/scripts/dev/).",
      );
    }
    const missing: string[] = [];
    // access(), not Bun.file().exists(): /dev/kvm is a character device
    // (exists() is false for non-regular files) and R|W also validates
    // that this uid may actually open it (kvm group membership).
    await access("/dev/kvm", fsConstants.R_OK | fsConstants.W_OK).catch(() => {
      missing.push("/dev/kvm (KVM not available or not accessible)");
    });
    if (!(await Bun.file(fcEnv.FIRECRACKER_KERNEL_PATH).exists())) {
      missing.push(`kernel at ${fcEnv.FIRECRACKER_KERNEL_PATH}`);
    }
    if (!(await Bun.file(fcEnv.FIRECRACKER_ROOTFS_PATH).exists())) {
      missing.push(`rootfs at ${fcEnv.FIRECRACKER_ROOTFS_PATH}`);
    }
    if (missing.length > 0) {
      throw new Error(
        `Firecracker orchestrator prerequisites missing: ${missing.join("; ")}. ` +
          `Build the artifacts with \`bun run firecracker:build\` (see docs/architecture/FIRECRACKER.md).`,
      );
    }
    // Fails loudly here (not at first run) when the binary is absent.
    const version =
      (await this.execLocal([fcEnv.FIRECRACKER_BIN, "--version"])).split("\n")[0] ?? "";
    const versionMatch = /v?(\d+)\.(\d+)/.exec(version);
    const major = versionMatch ? Number(versionMatch[1]) : 0;
    const minor = versionMatch ? Number(versionMatch[2]) : 0;
    if (
      major < MIN_FIRECRACKER.major ||
      (major === MIN_FIRECRACKER.major && minor < MIN_FIRECRACKER.minor)
    ) {
      throw new Error(
        `Firecracker >= ${MIN_FIRECRACKER.major}.${MIN_FIRECRACKER.minor} required ` +
          `(older releases are exposed to CVE-2026-5747) — "${fcEnv.FIRECRACKER_BIN} --version" ` +
          `reported: ${version || "(empty)"}`,
      );
    }

    // Data dir before the jailer gates — initializeJailer validates the
    // directory chain it lives in.
    await mkdir(resolve(fcEnv.FIRECRACKER_DATA_DIR), { recursive: true, mode: 0o700 });

    if (fcEnv.FIRECRACKER_JAILER === "on") {
      await this.initializeJailer(fcEnv, version);
    } else {
      logger.warn(
        "FIRECRACKER_JAILER=off — VMMs will run UNJAILED (no chroot, no per-VM uid drop, " +
          "no cgroup bounds) under this process's uid. Development only; never run " +
          "production workloads this way.",
      );
    }

    await this.acquireHostLock(resolve(fcEnv.FIRECRACKER_DATA_DIR));
    await this.setupHostFirewall(fcEnv);
    this.initialized = true;
    // Exit reaper: when the platform dies mid-run nobody stops its
    // sandboxes — an exited VMM's record (and its
    // FIRECRACKER_MAX_CONCURRENT_VMS slot) would leak until the next daemon
    // restart. Deliberately no unref (consoleWatch's interval keeps the same
    // convention).
    this.exitReaper = setInterval(() => {
      void this.reapExitedVms(Date.now(), EXIT_REAP_AFTER_MS).catch(() => {});
    }, EXIT_REAPER_INTERVAL_MS);
    logger.info("Firecracker sandbox engine initialized", {
      version,
      kernel: fcEnv.FIRECRACKER_KERNEL_PATH,
      rootfs: fcEnv.FIRECRACKER_ROOTFS_PATH,
      subnetCidr: fcEnv.FIRECRACKER_SUBNET_CIDR,
    });
  }

  /**
   * The host firewall, once per boot: asks whether the kernel has an IPv6
   * stack (kept for every TAP created afterwards), then applies the policy
   * tables. Any refusal fails initialize().
   */
  private async setupHostFirewall(fcEnv: FirecrackerEnv): Promise<void> {
    this.hostIpv6 = await this.probeHostIpv6();
    if (!this.hostIpv6) {
      logger.info(
        "Host kernel has no IPv6 stack (ipv6.disable=1 or no ipv6 module): no IPv6 exists to " +
          "filter, so TAPs skip the IPv6 setting and the ip6 firewall table is not installed; " +
          "every IPv4 rule applies",
      );
    }
    await setupHostNetwork(this.hostExec, {
      subnetCidr: fcEnv.FIRECRACKER_SUBNET_CIDR,
      // The one host endpoint guests reach: the remote platform's ip:port
      // (it typically sits inside the deny CIDRs below), else the lo alias.
      platform: this.guestPlatform(),
      egressDenyCidrs: fcEnv.FIRECRACKER_EGRESS_DENY_CIDRS.split(",").filter(Boolean),
      // Escaped-VMM output guard (jailer mode): drop host-output traffic
      // originated by any jailed VMM uid toward IMDS/RFC1918/loopback —
      // the TAP-scoped rules above never see it (see host-net.ts).
      ...(fcEnv.FIRECRACKER_JAILER === "on" ? { vmmUidRange: jailUidRange(fcEnv) } : {}),
      // The uid this process runs as: the relay's connections to a guest's
      // control port are this process's own.
      daemonUid: process.getuid?.() ?? 0,
      ipv6: this.hostIpv6,
    });
  }

  /**
   * Jailer-mode boot gates (FIRECRACKER_JAILER=on): root, a working
   * jailer binary FROM THE SAME RELEASE as firecracker, a cgroup-v2
   * hierarchy when cgroup bounds are on, trustworthy jailer inputs
   * (binaries + directory chains), the chroot base, and world-readable
   * artifacts. Runs before the host lock so a misconfigured host fails
   * loudly at boot, never at the first run.
   */
  private async initializeJailer(fcEnv: FirecrackerEnv, fcVersion: string): Promise<void> {
    if (process.getuid?.() !== 0) {
      throw new Error(
        "FIRECRACKER_JAILER=on (the default) requires the daemon to run as root — the " +
          "jailer chroots each VMM and drops it to an unprivileged per-VM uid, which only " +
          "root can do. Run under the installed systemd unit (User=root), or set " +
          "FIRECRACKER_JAILER=off for unprivileged development (the VMM then runs " +
          "UNJAILED — never do this in production).",
      );
    }
    // Fails loudly here (not at first run) when the jailer binary is
    // absent/broken — same pattern as the firecracker version probe.
    const jailerVersion =
      (await this.execLocal([fcEnv.FIRECRACKER_JAILER_BIN, "--version"])).split("\n")[0] ?? "";
    // jailer and firecracker ship in the same upstream release tarball and
    // MUST come from the same release (upstream requirement). The installer
    // keeps the two in lockstep under <dataDir>/bin, but env overrides can
    // bypass it — enforce, don't assume.
    assertJailerVersionParity(fcVersion, jailerVersion);
    // Both binaries need real paths: `--exec-file` requires one, and the
    // trust checks below stat the resolved chain. A PATH problem surfaces
    // at boot, not at the first run.
    const fcBin = this.resolveFcBinPath(fcEnv);
    const jailerBin = this.resolveJailerBinPath(fcEnv);
    // cgroup-v2 probe: with FIRECRACKER_JAIL_CGROUPS=on the jailer writes
    // memory.max/pids.max under the unified hierarchy and exits with
    // CgroupHierarchyMissing on a v1/hybrid host — at the FIRST RUN, long
    // after initialize() reported green. Probe here instead.
    if (fcEnv.FIRECRACKER_JAIL_CGROUPS === "on") {
      await this.assertCgroupV2Controllers(["memory", "pids", "cpu"]);
    }
    // Jailer input trust (upstream places this on the operator): the two
    // binaries must be root-owned and not group/world-writable along their
    // whole path chain — the jailer copies --exec-file into every chroot
    // and runs it as the VMM. The chroot base / data dir chains must not
    // be world-writable (an attacker-writable parent lets the jail tree be
    // swapped out from under the daemon). Ownership of the dirs is not
    // enforced: dev/CI layouts legitimately live under user homes.
    await this.assertTrustedPathChain(fcBin, "FIRECRACKER_BIN", { requireRootOwned: true });
    await this.assertTrustedPathChain(jailerBin, "FIRECRACKER_JAILER_BIN", {
      requireRootOwned: true,
    });
    // Chroot base: sibling of the runs dir, same filesystem as the
    // artifacts (hardlink constraint — see jail.ts).
    await mkdir(jailChrootBase(fcEnv.FIRECRACKER_DATA_DIR), { recursive: true, mode: 0o700 });
    await this.assertTrustedPathChain(jailChrootBase(fcEnv.FIRECRACKER_DATA_DIR), "jail base", {
      requireRootOwned: false,
    });
    await this.assertTrustedPathChain(resolve(fcEnv.FIRECRACKER_DATA_DIR), "FIRECRACKER_DATA_DIR", {
      requireRootOwned: false,
    });
    // The kernel/rootfs are hardlinked into every VM's chroot and read
    // by unprivileged per-VM uids → they must be root:root 0644. They
    // are not secret (public release artifacts); enforce, don't document.
    for (const artifact of [
      resolve(fcEnv.FIRECRACKER_KERNEL_PATH),
      resolve(fcEnv.FIRECRACKER_ROOTFS_PATH),
    ]) {
      try {
        await chown(artifact, 0, 0);
        await chmod(artifact, 0o644);
      } catch (err) {
        throw new Error(
          `Firecracker jailer: could not make "${artifact}" root:root 0644 (jailed VMMs ` +
            `hardlink and read it as unprivileged uids): ${getErrorMessage(err)}`,
          { cause: err },
        );
      }
    }
    logger.info("Firecracker jailer enabled", {
      jailerVersion,
      uidBase: fcEnv.FIRECRACKER_JAIL_UID_BASE,
      cgroups: fcEnv.FIRECRACKER_JAIL_CGROUPS,
    });
  }

  /** Resolve FIRECRACKER_BIN to an absolute path (cached) — jailer `--exec-file`. */
  private resolveFcBinPath(fcEnv: FirecrackerEnv): string {
    if (this.fcBinResolved) return this.fcBinResolved;
    const bin = fcEnv.FIRECRACKER_BIN;
    const resolved = bin.includes("/") ? resolve(bin) : Bun.which(bin);
    if (!resolved) {
      throw new Error(
        `Firecracker jailer: FIRECRACKER_BIN "${bin}" was not found on PATH — the jailer's ` +
          `--exec-file requires a resolvable binary path`,
      );
    }
    this.fcBinResolved = resolved;
    return resolved;
  }

  /** Resolve FIRECRACKER_JAILER_BIN to an absolute path (cached). */
  private resolveJailerBinPath(fcEnv: FirecrackerEnv): string {
    if (this.jailerBinResolved) return this.jailerBinResolved;
    const bin = fcEnv.FIRECRACKER_JAILER_BIN;
    const resolved = bin.includes("/") ? resolve(bin) : Bun.which(bin);
    if (!resolved) {
      throw new Error(`Firecracker jailer: FIRECRACKER_JAILER_BIN "${bin}" was not found on PATH`);
    }
    this.jailerBinResolved = resolved;
    return resolved;
  }

  /**
   * Boot probe for the unified cgroup-v2 hierarchy: the named controllers
   * must appear in /sys/fs/cgroup/cgroup.controllers. On a v1/hybrid host
   * (or without delegation) the file is absent or lacks them — fail HERE
   * with the escape hatch spelled out, not at the first run as an opaque
   * jailer CgroupHierarchyMissing crash.
   */
  private async assertCgroupV2Controllers(needed: string[]): Promise<void> {
    const controllers = await Bun.file("/sys/fs/cgroup/cgroup.controllers")
      .text()
      .catch(() => null);
    const available = controllers?.trim().split(/\s+/) ?? [];
    const missing = needed.filter((c) => !available.includes(c));
    if (controllers === null || missing.length > 0) {
      throw new Error(
        `Firecracker jailer: FIRECRACKER_JAIL_CGROUPS=on requires the cgroup-v2 unified ` +
          `hierarchy with the ${needed.join("+")} controllers, but ` +
          (controllers === null
            ? `/sys/fs/cgroup/cgroup.controllers is not readable (cgroup v1/hybrid host?)`
            : `controller(s) ${missing.join(", ")} are not enabled at the root`) +
          `. Enable cgroup v2 on this host, or set FIRECRACKER_JAIL_CGROUPS=off to keep ` +
          `the jail without resource bounds.`,
      );
    }
  }

  /**
   * Walk `path` and every parent up to `/`, enforcing the jailer-input
   * trust rules (upstream explicitly delegates these to the operator):
   * no component may be world-writable, and — for the binaries the jailer
   * will copy into chroots and exec — every component must be root-owned
   * and not group-writable either. The sticky bit does not exempt a dir:
   * jailer inputs have no business living under /tmp-style directories.
   */
  private async assertTrustedPathChain(
    path: string,
    what: string,
    opts: { requireRootOwned: boolean },
  ): Promise<void> {
    let current = resolve(path);
    for (;;) {
      const st = await stat(current).catch((err: unknown) => {
        throw new Error(
          `Firecracker jailer: cannot stat "${current}" while validating ${what}: ` +
            getErrorMessage(err),
        );
      });
      const badModeBits = opts.requireRootOwned ? 0o022 : 0o002;
      if ((st.mode & badModeBits) !== 0) {
        throw new Error(
          `Firecracker jailer: "${current}" (in the path of ${what}) is ` +
            `${opts.requireRootOwned ? "group/world" : "world"}-writable ` +
            `(mode ${(st.mode & 0o7777).toString(8)}) — a writable component lets an ` +
            `unprivileged user swap the jailer's inputs. Tighten its permissions.`,
        );
      }
      if (opts.requireRootOwned && st.uid !== 0) {
        throw new Error(
          `Firecracker jailer: "${current}" (in the path of ${what}) is owned by uid ` +
            `${st.uid}, not root — the jailer executes this input as the VMM; only ` +
            `root-owned chains are trusted.`,
        );
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  /**
   * Kill every sandbox this engine runs, whichever platform started it, then
   * remove the host firewall. A daemon that stops can relay to none of them.
   */
  async shutdown(): Promise<void> {
    if (this.exitReaper) {
      clearInterval(this.exitReaper);
      this.exitReaper = undefined;
    }
    // No start begins from here, and every start in flight is stopped as
    // stopSandbox stops one: marked, then awaited, so the start's own
    // teardown removes what it built. The wait is bounded; past it the
    // records are torn down below and the boot's post-spawn check kills a
    // VMM spawned later (what that start writes after is swept by the next
    // daemon boot, which kills every sandbox left on the host).
    this.shuttingDown = true;
    const starts = [...this.startsInFlight.entries()];
    for (const [id, start] of starts) {
      start.stopRequested = true;
      const booting = this.vms.get(id);
      if (booting) booting.stopping = true;
    }
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(starts.map(([, start]) => start.settled)),
      new Promise<void>((resolveWait) => {
        waitTimer = setTimeout(resolveWait, SHUTDOWN_START_WAIT_MS);
      }),
    ]);
    clearTimeout(waitTimer);
    // Full per-run teardown (VM, TAP, sockets, run dirs) BEFORE removing
    // the host firewall — a VM must never outlive the policy table.
    const records = [...this.vms.values()];
    for (const vm of records) vm.stopping = true;
    await Promise.all(records.map((vm) => this.destroyVm(vm, 5, "shutdown")));
    this.vms.clear();
    await teardownHostNetwork(this.hostExec);
    if (this.socketDirPromise) {
      const socketDir = await this.socketDirPromise.catch(() => null);
      if (socketDir) await rm(socketDir, { recursive: true, force: true }).catch(() => {});
      this.socketDirPromise = null;
    }
    if (this.hostLockPath) {
      await rm(this.hostLockPath, { force: true }).catch(() => {});
      this.hostLockPath = null;
    }
  }

  /**
   * Boot-time sweep of what a crashed predecessor daemon left on this host
   * (VMMs, TAPs, jails, cgroups, run dirs). Runs once, before the daemon
   * accepts work. It kills every sandbox it finds, whichever platform
   * instance started it, running or not: a restarted daemon has no record
   * of them, so it cannot relay to any of them — none can do work for its
   * platform again, which sees its run fail and stops it by id (a no-op
   * by then). This daemon is the host's only owner (host lock).
   */
  async cleanupOrphans(): Promise<HostSweepReport> {
    const fcEnv = getFirecrackerEnv();
    const dataDir = resolve(fcEnv.FIRECRACKER_DATA_DIR);
    let vmms = 0;
    let sandboxes = 0;

    let entries: string[];
    try {
      // Only run directories: the data dir also holds the host-lock
      // pidfile (orchestrator.pid), which must survive the sweep.
      const dirents = await readdir(dataDir, { withFileTypes: true });
      entries = dirents.filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      entries = [];
    }
    for (const name of entries) {
      const dir = join(dataDir, name);
      const state = await this.readStateFile(dir);
      if (state && (state.jailUid !== undefined || state.chrootPath !== undefined)) {
        // Jailed run: every in-chroot VMM shares the SAME argv, so the
        // argv/socket identities below cannot discriminate. Match on the
        // jail itself instead (chroot root / reserved uid) — see
        // sweepJailedVmm. Recorded pid deliberately ignored: the jail
        // identity scan is strictly stronger than a pid-reuse guess.
        vmms += await this.sweepJailedVmm(state);
      } else if (state?.pid && state.pid > 0) {
        // A recorded pid may have been recycled by an unrelated process
        // since the crash — only kill it if /proc still shows a
        // firecracker VMM bound to THIS run's API socket.
        if (await this.pidIsOurVmm(state.pid, state.apiSocketPath)) {
          if (this.killPid(state.pid)) vmms++;
        } else {
          logger.warn("Orphan sweep: pid is not this run's firecracker VMM — skipping kill", {
            runId: state.runId,
            pid: state.pid,
          });
        }
      } else if (state?.apiSocketPath) {
        // Pre-spawn crash window: startSandbox persists the api socket path
        // BEFORE it records the pid. A daemon crash
        // in between leaves a running VMM with no pid on disk — find it by
        // the exact `--api-sock` it was launched with. Conservative: only
        // a /proc entry that IS a firecracker VMM referencing this socket
        // is a positive match; anything else is left untouched.
        const pid = await this.findVmmByApiSocket(state.apiSocketPath);
        if (pid !== null && this.killPid(pid)) vmms++;
      }
      if (state?.tapDevice) {
        await deleteTap(this.hostExec, state.tapDevice).catch(() => {});
      }
      // Reclaim the run's jail tree (chrootPath = <jailDir>/root — remove
      // the whole <jailDir>). Hardlinks only drop a link count; the
      // shared artifacts survive. Best-effort like every step here.
      // Containment first: this is a recursive root rm whose target comes
      // from an on-disk JSON file — a corrupted state.json must never aim
      // it outside the jail base (chrootPath:"/x" would rm "/").
      if (state?.chrootPath) {
        const jailBase = jailChrootBase(fcEnv.FIRECRACKER_DATA_DIR);
        const jailDir = dirname(resolve(state.chrootPath));
        if (jailDir.startsWith(jailBase + sep)) {
          await rm(jailDir, { recursive: true, force: true }).catch(() => {});
        } else {
          logger.warn(
            "Orphan sweep: state.json chrootPath resolves outside the jail base — skipping rm",
            { runId: state.runId, chrootPath: state.chrootPath, jailBase },
          );
        }
        if (state.jailId) await this.removeJailCgroup(state.jailId);
      }
      // Preserve the crashed sandbox's console before its dir is reclaimed —
      // a crash-swept sandbox is exactly the kind that needs post-mortem
      // forensics.
      const orphanRunId = state?.runId ?? name;
      const orphanTail = await this.readConsoleTail(
        join(dir, "console.log"),
        CONSOLE_ARCHIVE_BYTES,
      );
      await this.archiveConsole(orphanRunId, orphanTail).catch((err) => {
        logger.warn("Firecracker orphan console archive failed — continuing sweep", {
          runId: orphanRunId,
          error: getErrorMessage(err),
        });
      });
      logger.info("Firecracker sandbox destroyed", {
        runId: orphanRunId,
        reason: "orphan-sweep" satisfies TeardownReason,
        uptimeMs: 0,
      });
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      sandboxes++;
    }

    // Jail residue with NO state file at all (crash between chroot prep
    // and the pre-spawn state write, or a wiped data dir): a firecracker
    // whose /proc root points under OUR chroot base is positively ours.
    vmms += await this.sweepJailBase();

    // Empty per-VM cgroup dirs orphaned by a reap-timeout teardown: when a
    // D-state VMM outlives its runDir/state.json, nothing above reaches its
    // cgroup — once the kernel finally releases the process the dir sits
    // empty under appstrate-fc/ forever. rmdir(2) only: a still-populated
    // group fails and is left alone.
    await this.sweepJailCgroups();

    // Sweep TAP devices with no backing run dir (crash between TAP create
    // and state write). The platform owns the `afc<n>` namespace.
    try {
      for (const tap of await listTapDevices(this.hostExec)) {
        await deleteTap(this.hostExec, tap).catch(() => {});
      }
    } catch (err) {
      logger.warn("Firecracker orphan TAP sweep failed", { error: getErrorMessage(err) });
    }

    // Reclaim the socket root a crashed predecessor left behind. The root
    // is deterministic per data dir, so this successor finds it; any VMM
    // that held a socket in it was already killed above. Safe to remove
    // wholesale here: the sweep runs at boot before ensureSocketDir creates
    // this daemon's own socket (it is lazy, first-run only).
    await rm(this.socketRoot(), { recursive: true, force: true }).catch(() => {});

    return { vmms, sandboxes };
  }

  // -------------------------------------------------------------------------
  // Sandboxes
  // -------------------------------------------------------------------------

  /** Booted microVMs plus in-flight starts holding a reserved slot. */
  private activeSlots(): number {
    return this.vms.size + this.creatingSandboxes.size;
  }

  /**
   * Start a sandbox: allocate its host resources (TAP, /30, jail), build
   * the sidecar's launch, boot the microVM. Resolves once the VMM runs —
   * the sidecar's control port answers a few seconds later. A start that
   * fails half-way leaves nothing behind: whatever it built is torn down
   * before the error propagates.
   */
  async startSandbox(spec: SandboxStartSpec): Promise<void> {
    const resources = checkedResources(spec.resources);
    if (!Number.isSafeInteger(spec.maxLifetimeSeconds) || spec.maxLifetimeSeconds <= 0) {
      throw new Error("Invalid sandbox lifetime: maxLifetimeSeconds must be a positive integer.");
    }
    // Registered before the first await, so a stop arriving at any point
    // of the start finds it. A second start of the id is a duplicate.
    if (this.startsInFlight.has(spec.id)) throw new SandboxExistsError(spec.id);
    let settle!: () => void;
    const start = {
      settled: new Promise<void>((resolveSettled) => {
        settle = resolveSettled;
      }),
      stopRequested: false,
    };
    this.startsInFlight.set(spec.id, start);
    try {
      const vm = await this.allocate(spec.id);
      try {
        if (start.stopRequested) {
          throw new Error(
            `Firecracker sandbox engine: sandbox ${spec.id} was stopped while starting`,
          );
        }
        await this.boot(vm, spec, resources);
      } catch (err) {
        vm.stopping = true;
        await this.destroyVm(vm, 0, "start-failed");
        throw err;
      }
    } finally {
      this.startsInFlight.delete(spec.id);
      settle();
    }
  }

  /**
   * Stop a sandbox and remove everything its start created. Idempotent: an
   * id with no sandbox (never started, already stopped) is a no-op. A stop
   * of an id whose start is in flight marks it stopped — the start then
   * aborts at its next check, the boot's latch right after the VMM spawns
   * included — and waits for that start to settle before tearing down:
   * once this resolves, nothing of `id` runs or remains on disk.
   */
  async stopSandbox(id: string): Promise<void> {
    const start = this.startsInFlight.get(id);
    if (start) {
      start.stopRequested = true;
      const booting = this.vms.get(id);
      if (booting) booting.stopping = true;
      await start.settled;
    }
    const vm = this.vms.get(id);
    if (!vm) return;
    vm.stopping = true;
    await this.destroyVm(vm, this.sigtermGraceSeconds, "stopped");
  }

  /**
   * The relay's upstream for a sandbox whose VMM runs, `null` for any other
   * id: `http://<guest ip>:<control port>` — the fixed control port, the
   * address this engine allocated to that id — and the sandbox's signal,
   * aborted when it stops.
   */
  controlUpstream(id: string): { origin: string; signal: AbortSignal } | null {
    const vm = this.vms.get(id);
    if (!vm || vm.stopping || vm.proc === null || vm.exitedAt !== undefined) return null;
    return {
      origin: `http://${vm.subnet.guestIp}:${GUEST_CONTROL_PORT}`,
      signal: vm.streams.signal,
    };
  }

  /**
   * The ids of the sandboxes this engine holds: every start in flight (a
   * stop of one waits for the start, see {@link stopSandbox}) and every
   * recorded sandbox not yet torn down. One id per sandbox.
   */
  async listSandboxes(): Promise<readonly string[]> {
    return [...new Set([...this.startsInFlight.keys(), ...this.vms.keys()])];
  }

  /** Tear down every sandbox whose VMM already exited; returns how many. */
  reapExited(): Promise<number> {
    return this.reapExitedVms(Date.now(), 0);
  }

  /**
   * Reserve the id, admit it under FIRECRACKER_MAX_CONCURRENT_VMS, and
   * allocate its run dir, subnet, TAP and (jailer mode) jail layout. On any
   * failure everything allocated so far is released.
   */
  private async allocate(id: string): Promise<VmRecord> {
    if (this.shuttingDown) {
      throw new Error("Firecracker sandbox engine is shutting down — refusing to start a sandbox.");
    }
    if (!this.initialized) {
      throw new Error(
        "Firecracker sandbox engine is not initialized (host firewall setup failed or " +
          "never ran) — refusing to start a sandbox without host↔guest isolation. " +
          "Check the boot logs for the initialize() failure.",
      );
    }
    // Defense in depth: the daemon route already rejects an unsafe id
    // (protocol.ts), but the smoke harness drives this engine directly and
    // the id reaches the filesystem verbatim (join(dataDir, id) below,
    // <archive>/<id>.log at teardown).
    if (!SANDBOX_ID_RE.test(id)) {
      throw new Error(
        `Firecracker sandbox engine: id "${id}" is outside the safe identifier ` +
          `charset — refusing (it reaches the filesystem verbatim)`,
      );
    }
    // One sandbox per id, ever-live. Checked here and reserved below in the
    // SAME synchronous stretch (no await between check and add) so two
    // concurrent starts for one id cannot both pass. A record still in `vms`
    // (including one whose teardown is in flight) also counts.
    if (this.vms.has(id) || this.creatingSandboxes.has(id)) {
      throw new SandboxExistsError(id);
    }
    const fcEnv = getFirecrackerEnv();
    // Admission control BEFORE any allocation: overcommitting host RAM
    // with unbounded concurrent VMs is worse than failing the start fast.
    // The gate counts booted VMs PLUS in-flight starts (see activeSlots).
    const maxVms = fcEnv.FIRECRACKER_MAX_CONCURRENT_VMS;
    if (maxVms > 0 && this.activeSlots() >= maxVms) {
      throw new Error(
        `Firecracker sandbox engine at capacity: ${this.activeSlots()}/${maxVms} concurrent ` +
          `microVMs (FIRECRACKER_MAX_CONCURRENT_VMS) — refusing to start sandbox ${id}`,
      );
    }
    this.creatingSandboxes.add(id);
    try {
      const jailerOn = fcEnv.FIRECRACKER_JAILER === "on";
      // Jailer mode needs no tmpdir socket root — the API socket lives
      // inside the chroot (see below).
      const socketDir = jailerOn ? null : await this.ensureSocketDir();
      const runDir = join(resolve(fcEnv.FIRECRACKER_DATA_DIR), id);
      await mkdir(runDir, { recursive: true, mode: 0o700 });

      // allocate() can throw (subnet pool exhausted) AFTER the mkdir above —
      // reclaim the just-created runDir so a failed admission leaves nothing.
      let subnet: RunSubnet;
      try {
        subnet = this.allocator.allocate();
      } catch (err) {
        await rm(runDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
      let jail: JailPaths | undefined;
      try {
        // Compute the jail layout BEFORE the TAP exists: computeJailPaths
        // throws on the AF_UNIX socket-length guard (too-deep
        // FIRECRACKER_DATA_DIR) and must roll back only the index + dir.
        if (jailerOn) {
          jail = computeJailPaths({
            dataDir: fcEnv.FIRECRACKER_DATA_DIR,
            fcExecName: fcExecName(fcEnv.FIRECRACKER_BIN),
            runId: id,
            subnetIndex: subnet.index,
            uidBase: fcEnv.FIRECRACKER_JAIL_UID_BASE,
          });
        }
        // Jailed VMMs run as an unprivileged per-VM uid — the TAP must be
        // born owned by that uid or TUNSETIFF fails (see createTap).
        await createTap(this.hostExec, subnet, {
          ...(jail ? { ownerUid: jail.uid } : {}),
          ipv6: this.hostIpv6,
        });
      } catch (err) {
        this.allocator.release(subnet.index);
        await rm(runDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
      // Jailer mode: the socket sits at the jailer-conventional
      // /run/firecracker.socket INSIDE the chroot; host-side we reach it
      // at <root>/run/firecracker.socket (length-guarded above).
      // Direct mode: NOT under runDir — AF_UNIX paths are capped at ~108
      // bytes (SUN_LEN) and FIRECRACKER_DATA_DIR/<id>/ routinely exceeds
      // it. The socket dir is a short, deterministic per-data-dir 0700
      // directory under tmpdir (see ensureSocketDir). The subnet index is
      // unique among this engine's live sandboxes.
      const apiSocketPath = jail
        ? jail.apiSocketHostPath
        : join(socketDir as string, `afc-${subnet.index}.sock`);
      // Persist the socket path (+ jail identity) BEFORE the VMM spawns
      // (the pid is added once it exists). A daemon crash in between would
      // otherwise leave a VMM the pid-based orphan sweep cannot see — the
      // boot sweep falls back to matching this socket path (direct) or the
      // chroot/uid (jailed) against /proc (see cleanupOrphans).
      await this.writeStateFile(runDir, {
        runId: id,
        tapDevice: subnet.tapDevice,
        apiSocketPath,
        ...(jail ? { jailId: jail.jailId, jailUid: jail.uid, chrootPath: jail.rootDir } : {}),
      });

      const vm: VmRecord = {
        runId: id,
        subnet,
        runDir,
        consolePath: join(runDir, "console.log"),
        apiSocketPath,
        proc: null,
        stopping: false,
        streams: new AbortController(),
        ...(jail ? { jail } : {}),
      };
      this.vms.set(id, vm);
      return vm;
    } finally {
      // A sandbox that reached `vms.set` is now counted by `this.vms.size`;
      // one that threw released its subnet/dir above. Either way the
      // reservation is done.
      this.creatingSandboxes.delete(id);
    }
  }

  /**
   * Tear down one sandbox's VM + network + on-disk state. Idempotent AND
   * single-flight: concurrent teardowns for the same sandbox (a double stop
   * from the wire, the exit reaper racing a stop, shutdown racing a stop)
   * all await ONE underlying teardown — the subnet index, the TAP
   * device and the `vms` record are released exactly once, so a second
   * teardown can never delete a TAP name a new run has already re-drawn
   * from the allocator.
   */
  private destroyVm(vm: VmRecord, graceSeconds: number, reason: TeardownReason): Promise<void> {
    vm.teardown ??= this.destroyVmOnce(vm, graceSeconds, reason);
    return vm.teardown;
  }

  /**
   * The actual teardown — only ever entered once per record via destroyVm.
   * Never throws: every fallible op inside is caught — partial failures
   * are logged and swept at next boot.
   */
  private async destroyVmOnce(
    vm: VmRecord,
    graceSeconds: number,
    reason: TeardownReason,
  ): Promise<void> {
    if (vm.consoleWatch) clearInterval(vm.consoleWatch);
    if (vm.lifetimeTimer) clearTimeout(vm.lifetimeTimer);
    vm.streams.abort();
    // Kill AND confirm the reap BEFORE touching the VMM's resources: a
    // not-yet-reaped process still holds the TAP fd and populates its
    // cgroup, so deleting them first would only manufacture EBUSY.
    const vmmReaped = await this.killVm(vm, graceSeconds).catch((err: unknown) => {
      logger.warn("Firecracker VMM kill errored during teardown — continuing cleanup", {
        runId: vm.runId,
        error: getErrorMessage(err),
      });
      return false;
    });
    // Teardown observability: read the console tail ONCE, archive it, and
    // emit a structured line — all BEFORE the run dir (with console.log) is
    // deleted below. No silent path from boot to gone.
    const tail = await this.readConsoleTail(vm.consolePath, CONSOLE_ARCHIVE_BYTES);
    await this.archiveConsole(vm.runId, tail).catch((err) => {
      logger.warn("Firecracker console archive failed — continuing teardown", {
        runId: vm.runId,
        error: getErrorMessage(err),
      });
    });
    logger.info("Firecracker sandbox destroyed", {
      runId: vm.runId,
      reason: this.effectiveTeardownReason(vm, reason),
      vmmReaped,
      uptimeMs: vm.bootedAt !== undefined ? Date.now() - vm.bootedAt : 0,
    });
    try {
      // Retried: right after the kill the kernel may still be releasing
      // the VMM's TAP fd, so the first `ip link del` can transiently fail.
      await this.retryCleanup(() => deleteTap(this.hostExec, vm.subnet.tapDevice));
      // ORDERING HAZARD — the index is released only AFTER the confirmed
      // TAP delete: releasing it while the device lingers would poison the
      // next run that draws the same index (its `ip tuntap add` fails on
      // the existing device), and a re-drawn TAP name must never be
      // re-deleted by this stale teardown. A stuck index is reclaimed by
      // the boot-time orphan sweep.
      this.allocator.release(vm.subnet.index);
    } catch (err) {
      logger.warn("Failed to delete TAP device after retries — keeping its subnet index reserved", {
        runId: vm.runId,
        tap: vm.subnet.tapDevice,
        attempts: CLEANUP_RETRY_ATTEMPTS,
        error: getErrorMessage(err),
      });
    }
    if (vm.jail) {
      // The whole jail tree — chroot root, exec copy, hardlinks (the
      // shared artifacts just lose a link count), config drive, socket.
      await removeJailDir(vm.jail.jailDir, this.jailFs).catch((err) => {
        logger.warn("Failed to remove the run's jail chroot tree", {
          runId: vm.runId,
          jailDir: vm.jail?.jailDir,
          error: getErrorMessage(err),
        });
      });
      await this.removeJailCgroup(vm.jail.jailId);
    }
    await rm(vm.apiSocketPath, { force: true }).catch(() => {});
    await rm(vm.runDir, { recursive: true, force: true }).catch(() => {});
    this.vms.delete(vm.runId);
  }

  /**
   * Exit-reaper sweep: destroy every record whose VMM exited at least
   * `graceMs` ago. An exited VMM is provably finished — the guest powers
   * off only once its sidecar ended — so reaping it never touches a live
   * sandbox. Without the sweep a platform that died mid-run would leak the
   * VmRecord, its TAP + subnet index and its FIRECRACKER_MAX_CONCURRENT_VMS
   * slot until daemon restart. Returns the number of records reaped.
   */
  private async reapExitedVms(now: number, graceMs: number): Promise<number> {
    let reaped = 0;
    for (const vm of [...this.vms.values()]) {
      if (vm.exitedAt === undefined || now - vm.exitedAt < graceMs) continue;
      logger.info("VMM exited and no platform stopped the sandbox — reaping", {
        runId: vm.runId,
        idleMs: now - vm.exitedAt,
      });
      // destroyVmOnce never throws — no retry branch needed here.
      await this.destroyVm(vm, 0, "reaper");
      reaped++;
    }
    return reaped;
  }

  /**
   * Generic bounded retry: run `op` up to `attempts` times, sleeping
   * `baseMs` between attempts and multiplying the delay by `backoff` after
   * each failure (`backoff: 1` = fixed interval). The last error
   * propagates so each caller decides how loudly to log.
   */
  private async retryOp(
    op: () => Promise<unknown>,
    opts: { attempts: number; baseMs: number; backoff: number },
  ): Promise<void> {
    let delayMs = opts.baseMs;
    for (let attempt = 1; ; attempt++) {
      try {
        await op();
        return;
      } catch (err) {
        if (attempt >= opts.attempts) throw err;
        await new Promise((r) => setTimeout(r, delayMs));
        delayMs *= opts.backoff;
      }
    }
  }

  /**
   * Bounded retry for teardown host ops that transiently fail while the
   * kernel finishes releasing a just-killed VMM's resources — cgroup
   * rmdir answers EBUSY until the VMM is fully reaped, and a TAP delete
   * can race the fd release the same way. Backoff doubles per attempt
   * (base {@link cleanupRetryBaseMs}).
   */
  private retryCleanup(op: () => Promise<unknown>): Promise<void> {
    return this.retryOp(op, {
      attempts: CLEANUP_RETRY_ATTEMPTS,
      baseMs: this.cleanupRetryBaseMs,
      backoff: 2,
    });
  }

  /**
   * Removal of the per-VM cgroup dir the jailer created
   * (`/sys/fs/cgroup/appstrate-fc/<jailId>`, cgroup v2). rmdir(2) only —
   * cgroupfs semantics: succeeds once the VMM is reaped and the group is
   * empty. Retried (a just-killed VMM may not be reaped yet → EBUSY);
   * absent (ENOENT) is success, handled inside the op so it never burns a
   * retry; anything that survives the retries is logged and left for the
   * boot sweep — never swallowed silently.
   */
  private async removeJailCgroup(jailId: string): Promise<void> {
    const parent = join("/sys/fs/cgroup", JAIL_PARENT_CGROUP);
    const path = join(parent, jailId);
    // Containment: at boot this jailId comes from an on-disk state.json — a
    // crafted value ("../../…") must never aim the rmdir outside the
    // appstrate-fc slice. join() has already normalized any traversal, so a
    // resolved path that no longer sits under the parent is rejected. The
    // in-memory teardown caller passes a trusted jailId and always passes.
    if (!resolve(path).startsWith(resolve(parent) + sep)) {
      logger.warn("Skipping cgroup removal: jailId escapes the appstrate-fc slice", { jailId });
      return;
    }
    try {
      await this.retryCleanup(async () => {
        try {
          await rmdir(path);
        } catch (err) {
          // Already gone (or the jailer never created it) — success.
          if (!isMissingFsEntry(err)) throw err;
        }
      });
    } catch (err) {
      logger.warn("Failed to remove the run's per-VM cgroup after retries — left for boot sweep", {
        jailId,
        attempts: CLEANUP_RETRY_ATTEMPTS,
        error: getErrorMessage(err),
      });
    }
  }

  /**
   * Boot-time sweep of EVERY per-VM cgroup dir under the appstrate-fc
   * slice (see cleanupOrphans). rmdir(2) only — cgroupfs refuses to remove
   * a populated group, so a dir that still hosts a live VMM survives.
   */
  private async sweepJailCgroups(): Promise<void> {
    const base = join("/sys/fs/cgroup", JAIL_PARENT_CGROUP);
    let dirents;
    try {
      dirents = await readdir(base, { withFileTypes: true });
    } catch {
      return; // Slice absent — the jailer never ran with cgroups on this host.
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      await rmdir(join(base, dirent.name)).catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  /** The one host endpoint guests reach — see {@link GuestPlatformEndpoint}. */
  private guestPlatform(): GuestPlatformEndpoint {
    if (this.platformForward) return { kind: "forward", ...this.platformForward };
    return {
      kind: "lo_alias",
      ip: platformAliasIp(getFirecrackerEnv().FIRECRACKER_SUBNET_CIDR),
      port: loAliasPlatformPort(),
    };
  }

  private platformApiUrl(): string {
    // Remote-platform mode (appstrate-runner): the platform is NOT this
    // process — the operator-provided URL verbatim.
    if (this.platformApiUrlOverride !== undefined) return this.platformApiUrlOverride;
    const fcEnv = getFirecrackerEnv();
    return `http://${platformAliasIp(fcEnv.FIRECRACKER_SUBNET_CIDR)}:${loAliasPlatformPort()}`;
  }

  /**
   * The sidecar's env. The workspace, the run size and the lifetime the
   * sidecar gets are the ones decided here, never a value the caller put in
   * the launch spec: the workspace is the guest's own directory, the run
   * size is the microVM's (vmSizing) and no runner inside it is capped
   * further, the lifetime is the start spec's.
   */
  private buildSidecarEnv(spec: SandboxStartSpec): Record<string, string> {
    const launch: SidecarLaunchSpec = { ...spec.sidecar };
    delete launch.workspace;
    delete launch.runnerResources;
    if (spec.workspace) launch.workspace = { kind: "local", root: GUEST_WORKSPACE_PATH };
    launch.maxLifetimeSeconds = spec.maxLifetimeSeconds;
    const env = buildBaseSidecarEnv({
      spec: launch,
      baseEnv: pickOperatorSidecarEnv(),
      port: String(GUEST_CONTROL_PORT),
      runId: spec.id,
      platformApiUrl: this.platformApiUrl(),
      // The runners that opt into the workspace get the same directory.
      ...(spec.workspace
        ? { workspace: { kind: "directory" as const, path: GUEST_WORKSPACE_PATH } }
        : {}),
    });
    // The sidecar runs INSIDE the guest — its integration runners are
    // guest subprocesses, exactly the process-adapter contract.
    env.INTEGRATION_RUNTIME_ADAPTER = "process";
    return env;
  }

  /** Build the config drive, spawn the VMM, broker the credentials, arm the watchdogs. */
  private async boot(
    vm: VmRecord,
    spec: SandboxStartSpec,
    resources: { memoryBytes: number; nanoCpus: number } | null,
  ): Promise<void> {
    const fcEnv = getFirecrackerEnv();
    const sidecarEnv = this.buildSidecarEnv(spec);
    // Credential broker: with FIRECRACKER_CREDENTIAL_BROKER=mmds (default)
    // the secret keys are stripped off the config drive and served in-memory
    // via MMDS after boot; config-drive mode keeps inline delivery.
    const mmdsMode = fcEnv.FIRECRACKER_CREDENTIAL_BROKER === "mmds";
    const split = mmdsMode
      ? splitCredentials(sidecarEnv)
      : {
          driveSidecarEnv: sidecarEnv,
          mmdsPayload: { sidecar_env: {} } satisfies MmdsPayload,
        };
    // Capacity, fail-closed: a known secret NEVER falls back onto the
    // config drive. Payloads above Firecracker's 50 KiB store default get
    // the VMM's limits raised at spawn (see mmdsSpawnArgs); beyond the
    // operator ceiling the start fails loudly instead.
    const mmdsBytes = mmdsMode ? mmdsPayloadBytes(split.mmdsPayload) : 0;
    if (mmdsMode && mmdsBytes > fcEnv.FIRECRACKER_MMDS_MAX_BYTES) {
      throw new Error(
        `Firecracker sandbox engine: the sandbox's brokered credential payload is ${mmdsBytes} ` +
          `bytes, above FIRECRACKER_MMDS_MAX_BYTES (${fcEnv.FIRECRACKER_MMDS_MAX_BYTES}) — refusing ` +
          `to start sandbox ${spec.id} rather than write known secrets to the config drive. ` +
          `Raise the ceiling, or shrink the run's integration payload.`,
      );
    }

    const guestConfig = buildGuestConfig({
      sandboxId: spec.id,
      platformIp: this.guestPlatform().ip,
      platformPort: this.guestPlatform().port,
      hostIp: vm.subnet.hostIp,
      sidecarEnv: split.driveSidecarEnv,
      credentialSource: mmdsMode ? "mmds" : "inline",
    });

    const configDrivePath = join(vm.runDir, "config.img");
    await this.buildConfigDrive(vm.runDir, configDrivePath, guestConfig);

    const sizing = vmSizing(resources);
    const proc = await this.spawnVmm(
      vm,
      configDrivePath,
      sizing,
      mmdsMode ? { payloadBytes: mmdsBytes } : null,
    );
    vm.proc = proc;
    vm.bootedAt = Date.now();
    drainStream(proc, `fc:${spec.id}`);
    // Boot-window stop latch: a stop that landed during the boot marked the
    // record `stopping` and waits for this start to settle, so the fresh
    // VMM is killed here and the start's own teardown removes the rest.
    // Kept BEFORE the pid write: a stopped sandbox must not persist a pid
    // as if it were live.
    if (vm.stopping || vm.teardown !== undefined) {
      await this.killVm(vm, 0);
      throw new Error(`Firecracker sandbox engine: sandbox ${spec.id} was stopped during boot`);
    }
    // Mandatory (unlike the pre-spawn pid-less write): without the pid on
    // disk, a daemon crash leaves a VMM the boot sweep cannot kill. A VMM
    // we cannot account for must not run — the caller's teardown kills it.
    try {
      await this.writeStateFileStrict(vm.runDir, {
        runId: spec.id,
        tapDevice: vm.subnet.tapDevice,
        pid: proc.pid,
        apiSocketPath: vm.apiSocketPath,
        ...(vm.jail
          ? { jailId: vm.jail.jailId, jailUid: vm.jail.uid, chrootPath: vm.jail.rootDir }
          : {}),
      });
    } catch (err) {
      throw new Error(
        `Firecracker sandbox engine: failed to persist the VMM pid for sandbox ${spec.id} — ` +
          `refusing to leave it unsweepable: ${getErrorMessage(err)}`,
        { cause: err },
      );
    }

    // Credential broker: push the sandbox's secrets into the booted VMM's
    // in-memory MMDS store. The guest supervisor fetches them at boot;
    // until they land the sidecar would come up without credentials — so
    // this is FAIL-CLOSED: on failure the caller destroys the VM.
    if (mmdsMode) {
      try {
        await this.injectMmds(vm, split.mmdsPayload);
      } catch (err) {
        throw new Error(
          `Firecracker sandbox engine: MMDS credential injection failed for sandbox ${spec.id} — ` +
            `refusing to boot it without credentials: ${getErrorMessage(err)}`,
          { cause: err },
        );
      } finally {
        // Scrub the payload from the daemon heap regardless of outcome.
        scrubMmdsPayload(split.mmdsPayload);
      }
    }

    // A stop or shutdown that landed while the guest booted (the MMDS
    // injection) fails the start here, before any watcher is armed: the
    // start's own teardown kills the VMM and removes the rest.
    if (vm.stopping || vm.teardown !== undefined) {
      throw new Error(`Firecracker sandbox engine: sandbox ${spec.id} was stopped during boot`);
    }
    this.startConsoleWatch(vm, fcEnv.FIRECRACKER_MAX_CONSOLE_BYTES);
    // Hard lifetime ceiling: a host-side, last-resort bound on the guest's
    // wall-clock life. The sidecar stops itself at the same bound and the
    // platform's own timeout fires first when the platform is alive — this
    // timer only matters when neither can (a wedged guest, a partition).
    // Cleared by destroyVm.
    // Re-armed past `setTimeout`'s ceiling, which would otherwise fire at once.
    const maxLifetimeSeconds = spec.maxLifetimeSeconds;
    const armLifetime = (remainingMs: number): void => {
      vm.lifetimeTimer = setTimeout(
        () => {
          if (remainingMs > MAX_TIMER_MS) return armLifetime(remainingMs - MAX_TIMER_MS);
          logger.error("microVM exceeded its hard lifetime ceiling — killing", {
            runId: spec.id,
            maxLifetimeSeconds,
          });
          void this.killAbnormally(vm, "max-lifetime");
        },
        Math.min(remainingMs, MAX_TIMER_MS),
      );
    };
    armLifetime(maxLifetimeSeconds * 1000);
    // Fire-and-forget: `Bun.Subprocess.exited` never rejects and the
    // observer only stamps the record and logs.
    void proc.exited.then((code) => {
      if (vm.consoleWatch) clearInterval(vm.consoleWatch);
      // A guest that is gone answers no stream: end the ones the relay holds.
      vm.streams.abort();
      // Reaper anchor: the guest powered off (its sidecar ended) or the VMM
      // died — either way the sandbox is finished and may be reaped.
      vm.exitedAt = Date.now();
      if (code !== 0 && !vm.stopping) {
        logger.error("Firecracker VMM exited non-zero", {
          runId: spec.id,
          exitCode: code,
        });
      }
    });

    logger.info("Firecracker microVM booted", {
      runId: spec.id,
      pid: proc.pid,
      tap: vm.subnet.tapDevice,
      guestIp: vm.subnet.guestIp,
      vcpus: sizing.vcpuCount,
      memMib: sizing.memSizeMib,
    });
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  /**
   * Spawn the VMM — jailed (production default: chroot + per-VM uid +
   * cgroup bounds via the upstream jailer) or direct
   * (FIRECRACKER_JAILER=off, dev). Both paths share one process
   * contract: the returned handle's pid IS the VMM (the jailer exec()s
   * firecracker in-process — no --daemonize, no --new-pid-ns; see
   * jail.ts for why both flags would break that), stdout is the serial
   * console, `proc.exited` is the VMM exit.
   */
  private async spawnVmm(
    vm: VmRecord,
    configDrivePath: string,
    sizing: { vcpuCount: number; memSizeMib: number },
    mmds: { payloadBytes: number } | null,
  ): Promise<BunProcess> {
    const argv = vm.jail
      ? await this.prepareJailedSpawn(vm, vm.jail, configDrivePath, sizing, mmds)
      : await this.prepareDirectSpawn(vm, configDrivePath, sizing, mmds);
    // Firecracker refuses to bind over an existing socket file (stale from
    // a crashed predecessor that shared the pid+index pair).
    await rm(vm.apiSocketPath, { force: true }).catch(() => {});
    return Bun.spawn(argv, {
      cwd: vm.runDir,
      // Serial console (guest kernel + supervisor + workload stdout)
      // lands in one append-only file, archived at teardown.
      stdout: Bun.file(vm.consolePath),
      stderr: "pipe",
    });
  }

  /**
   * MMDS store-size flags for the firecracker argv. Firecracker bounds
   * both the in-VMM store (`--mmds-size-limit`, default = the HTTP API
   * payload cap) and the PUT body itself (`--http-api-max-payload-size`,
   * default 51200) — a brokered payload above the default needs BOTH
   * raised or the credential PUT 400s and the run fail-closes for the
   * wrong reason. The sandbox start has already bounded
   * `payloadBytes` by FIRECRACKER_MMDS_MAX_BYTES.
   */
  private mmdsSpawnArgs(mmds: { payloadBytes: number } | null): string[] {
    if (!mmds) return [];
    const needed = mmds.payloadBytes + MMDS_SAFETY_MARGIN_BYTES;
    if (needed <= MMDS_STORE_LIMIT_BYTES) return [];
    return ["--mmds-size-limit", String(needed), "--http-api-max-payload-size", String(needed)];
  }

  /** Direct (unjailed) spawn plan — host-absolute paths, dev only. */
  private async prepareDirectSpawn(
    vm: VmRecord,
    configDrivePath: string,
    sizing: { vcpuCount: number; memSizeMib: number },
    mmds: { payloadBytes: number } | null,
  ): Promise<string[]> {
    const fcEnv = getFirecrackerEnv();
    const vmConfig = buildVmConfig({
      kernelPath: resolve(fcEnv.FIRECRACKER_KERNEL_PATH),
      rootfsPath: resolve(fcEnv.FIRECRACKER_ROOTFS_PATH),
      configDrivePath,
      bootArgs: buildKernelBootArgs(vm.subnet),
      subnet: vm.subnet,
      vcpuCount: sizing.vcpuCount,
      memSizeMib: sizing.memSizeMib,
      mmds: mmds !== null,
    });
    const vmConfigPath = join(vm.runDir, "vmconfig.json");
    await writeFile(vmConfigPath, JSON.stringify(vmConfig, null, 2), { mode: 0o600 });
    return [
      fcEnv.FIRECRACKER_BIN,
      ...this.mmdsSpawnArgs(mmds),
      "--api-sock",
      vm.apiSocketPath,
      "--config-file",
      vmConfigPath,
    ];
  }

  /**
   * Jailed spawn plan: populate the chroot (hardlinked shared artifacts,
   * moved per-run secret config drive, chroot-relative vmconfig) and
   * build the jailer argv. Every path the VM config references is
   * CHROOT-relative — firecracker resolves them after pivot_root.
   */
  private async prepareJailedSpawn(
    vm: VmRecord,
    jail: JailPaths,
    configDrivePath: string,
    sizing: { vcpuCount: number; memSizeMib: number },
    mmds: { payloadBytes: number } | null,
  ): Promise<string[]> {
    const fcEnv = getFirecrackerEnv();
    await prepareChrootArtifacts(
      {
        rootDir: jail.rootDir,
        kernelPath: resolve(fcEnv.FIRECRACKER_KERNEL_PATH),
        rootfsPath: resolve(fcEnv.FIRECRACKER_ROOTFS_PATH),
      },
      this.jailFs,
    );
    // The config drive is SECRET and per-run: moved (never copied when
    // same-fs), owned by the jail uid, 0400 — only this VMM reads it.
    await placeChrootSecret(
      {
        from: configDrivePath,
        to: join(jail.rootDir, CHROOT_CONFIG_DRIVE_PATH),
        uid: jail.uid,
        gid: jail.gid,
      },
      this.jailFs,
    );
    const vmConfig = buildVmConfig({
      kernelPath: CHROOT_KERNEL_PATH,
      rootfsPath: CHROOT_ROOTFS_PATH,
      configDrivePath: CHROOT_CONFIG_DRIVE_PATH,
      bootArgs: buildKernelBootArgs(vm.subnet),
      subnet: vm.subnet,
      vcpuCount: sizing.vcpuCount,
      memSizeMib: sizing.memSizeMib,
      mmds: mmds !== null,
    });
    await writeChrootVmConfig(
      { rootDir: jail.rootDir, vmConfig, uid: jail.uid, gid: jail.gid },
      this.jailFs,
    );
    return buildJailerArgv({
      jailerBin: this.resolveJailerBinPath(fcEnv),
      fcBin: this.resolveFcBinPath(fcEnv),
      jail,
      ...(this.mmdsSpawnArgs(mmds).length > 0 ? { extraFcArgs: this.mmdsSpawnArgs(mmds) } : {}),
      ...(fcEnv.FIRECRACKER_JAIL_CGROUPS === "on"
        ? {
            cgroups: {
              // Guest RAM + VMM-process slack — a host-protection
              // ceiling (OOM reads as a crash), not workload QoS.
              memoryMaxBytes: (sizing.memSizeMib + JAIL_MEMORY_SLACK_MIB) * 1024 * 1024,
              pidsMax: JAIL_PIDS_MAX,
              // Bounds cpu.max so this VM can use exactly its vCPUs —
              // never the whole host (see buildJailerArgv).
              vcpuCount: sizing.vcpuCount,
            },
          }
        : {}),
    });
  }

  /**
   * Push the run's secrets into the VMM's in-memory MMDS store, with a
   * short retry loop: `PUT /mmds` can transiently fail in the window right
   * after spawn while the VMM binds its API socket. Firecracker allows the
   * PUT before or after boot, so retrying here is safe. Throws after the
   * final attempt — the caller fail-closes the run.
   */
  private async injectMmds(vm: VmRecord, payload: MmdsPayload): Promise<void> {
    const attempts = 5;
    try {
      // Fixed 200ms interval (backoff 1) — the socket-bind window this
      // absorbs is short and constant, unlike teardown's kernel-release
      // races.
      await this.retryOp(() => this.mmdsPut(vm.apiSocketPath, payload), {
        attempts,
        baseMs: 200,
        backoff: 1,
      });
    } catch (err) {
      throw new Error(`MMDS PUT failed after ${attempts} attempts: ${getErrorMessage(err)}`, {
        cause: err,
      });
    }
  }

  /**
   * Production MMDS PUT — writes the data store over the VMM's unix API
   * socket (same Bun `unix:` fetch extension `killVm` uses for
   * SendCtrlAltDel). In jailed mode `vm.apiSocketPath` is the host-side
   * path inside the chroot (`<root>/run/firecracker.socket`). Firecracker
   * answers `PUT /mmds` with 204 No Content on success.
   */
  private async defaultMmdsPut(apiSocketPath: string, payload: MmdsPayload): Promise<void> {
    const res = await fetch("http://localhost/mmds", {
      method: "PUT",
      // Bun extension — request over the VMM's unix API socket.
      unix: apiSocketPath,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      // A wedged/not-yet-bound VMM must not hang the boot path.
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) {
      throw new Error(`MMDS PUT returned HTTP ${res.status}`);
    }
  }

  /**
   * Attempt a graceful guest shutdown through the VMM API, then kill the
   * VMM process. SendCtrlAltDel is x86_64-only — on aarch64 the call
   * fails and we fall through to the kill, which is acceptable: by the
   * time stop is requested the run is already terminal platform-side.
   *
   * Returns whether the VMM is confirmed gone (no process, exited, or
   * reaped after the SIGKILL) — `false` means the reap was abandoned
   * (D-state) and the process may still hold its TAP fd / cgroup, so the
   * caller's resource cleanup should expect transient failures.
   */
  private async killVm(vm: VmRecord, graceSeconds: number): Promise<boolean> {
    const proc = vm.proc;
    if (!proc) return true;

    // Bun keeps losing Promise.race timers referenced on its event loop.
    // Reclaim each timeout even when the VMM exit wins immediately; otherwise
    // a clean runner shutdown waits for the full grace/reap bound.
    const exitBeforeTimeout = async (
      exitPromise: Promise<true>,
      timeoutMs: number,
    ): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          exitPromise,
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    if (graceSeconds > 0) {
      try {
        await fetch("http://localhost/actions", {
          method: "PUT",
          // Bun extension — request over the VMM's unix API socket.
          unix: vm.apiSocketPath,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action_type: "SendCtrlAltDel" }),
          // A wedged VMM must never block cancel/shutdown — abort fast
          // and fall through to the SIGKILL below.
          signal: AbortSignal.timeout(1_000),
        });
      } catch {
        // aarch64 / wedged VMM / socket already gone — fall through to
        // the kill.
      }
      const exited = await exitBeforeTimeout(
        proc.exited.then(() => true as const),
        graceSeconds * 1000,
      );
      if (exited) return true;
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already dead.
    }
    // Bounded reap: a VMM wedged in D-state (uninterruptible KVM/block
    // ioctl) survives even SIGKILL until the kernel releases it — an
    // unbounded await here would hang cancel/teardown/shutdown behind
    // one broken VM. Time-box, log loudly, and move on: the leaked
    // process and its resources are reclaimed by the boot-time sweep.
    const reaped = await exitBeforeTimeout(
      proc.exited.then(
        () => true as const,
        () => true as const,
      ),
      this.vmmReapTimeoutMs,
    );
    if (!reaped) {
      logger.error(
        "VMM did not reap after SIGKILL — possible D-state; leaking the process, " +
          "its resources will be swept at next boot",
        { runId: vm.runId, pid: proc.pid },
      );
    }
    return reaped;
  }

  /**
   * Materialise the guest config as a small read-only ext4 image
   * (`mkfs.ext4 -d`): no privileges needed, no size negotiation with
   * MMDS, and the secrets never touch the kernel command line.
   *
   * In-image ownership is forced to root:root with owner-only modes via
   * `debugfs` (unprivileged — it edits the image file, not a mount).
   * `mkfs -d` would otherwise preserve the staging files' owner = this
   * engine process's uid, and if that uid collides with an in-guest uid
   * (the sidecar's 1000, the 1100-1163 runner pool) that process could
   * read the whole launch spec.
   * Belt-and-suspenders with the supervisor's unmount before the sidecar
   * starts.
   */
  private async buildConfigDrive(
    runDir: string,
    imagePath: string,
    guestConfig: unknown,
  ): Promise<void> {
    const stagingDir = join(runDir, "config-drive");
    await rm(stagingDir, { recursive: true, force: true });
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    try {
      const payload = JSON.stringify(guestConfig);
      await writeFile(join(stagingDir, "config.json"), payload, { mode: 0o600 });

      // Payload + ext4 metadata headroom, floored at 1 MiB (mkfs minimum).
      // Byte length, not .length: the payload is written as UTF-8 and
      // JSON.stringify leaves non-ASCII unescaped — a mostly-multibyte
      // launch spec would overflow a code-unit-sized image and fail mkfs.
      const sizeBytes = Math.max(1024 * 1024, Buffer.byteLength(payload) * 2 + 512 * 1024);
      await rm(imagePath, { force: true });
      // Sparse pre-allocation in-process — no `truncate` child spawn.
      const image = await fsOpen(imagePath, "w", 0o600);
      try {
        await image.truncate(sizeBytes);
      } finally {
        await image.close();
      }
      await this.execLocal(["mkfs.ext4", "-q", "-d", stagingDir, imagePath]);
      // One debugfs run for all six ownership/mode fixups (`-f -` reads
      // the command list from stdin; a failing command still yields a
      // non-zero exit) instead of six child spawns on the boot path.
      const debugfsScript =
        [
          "sif / uid 0",
          "sif / gid 0",
          "sif / mode 040500",
          "sif /config.json uid 0",
          "sif /config.json gid 0",
          "sif /config.json mode 0100400",
        ].join("\n") + "\n";
      await this.execLocal(["debugfs", "-w", "-f", "-", imagePath], debugfsScript);
    } finally {
      // The staging dir holds the plaintext launch spec (credentials) —
      // it must not survive a mkfs/debugfs failure.
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Unprivileged local command (mkfs/debugfs/firecracker --version). */
  private async execLocal(cmd: string[], stdin?: string): Promise<string> {
    const { exitCode, stdout, stderr } = await spawnCollect(cmd, { stdin });
    if (exitCode !== 0) {
      throw new Error(`Command failed (${exitCode}): ${cmd.join(" ")} — ${stderr.trim()}`);
    }
    return stdout;
  }

  /**
   * PID-reuse guard for the orphan sweep: `true` only when /proc shows a
   * live process whose argv looks like a firecracker VMM AND (when the
   * state file recorded one) references this run's API socket.
   */
  private async pidIsOurVmm(pid: number, apiSocketPath?: string): Promise<boolean> {
    let cmdline: string;
    try {
      cmdline = await Bun.file(`/proc/${pid}/cmdline`).text();
    } catch {
      return false; // Process already gone.
    }
    const argv = cmdline.split("\0");
    if (!argv.some((arg) => arg.includes("firecracker"))) return false;
    return apiSocketPath === undefined || argv.includes(apiSocketPath);
  }

  /**
   * Scan /proc for the firecracker VMM launched with a given `--api-sock`
   * path — the pre-spawn orphan case where the crashed run's state.json
   * recorded the socket but never the pid. Returns the pid only on POSITIVE
   * identification (argv is a firecracker VMM AND references this exact
   * socket, via {@link pidIsOurVmm}); `null` otherwise, so a run is never
   * killed without it. Fail-closed on a host with no readable /proc.
   */
  private async findVmmByApiSocket(apiSocketPath: string): Promise<number | null> {
    for (const pid of await this.listProcPids()) {
      if (await this.pidIsOurVmm(pid, apiSocketPath)) return pid;
    }
    return null;
  }

  /** Numeric /proc entries; empty on hosts without /proc (fail closed). */
  private async listProcPids(): Promise<number[]> {
    try {
      const dirents = await readdir("/proc", { withFileTypes: true });
      return dirents
        .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
        .map((d) => Number(d.name));
    } catch {
      return []; // No /proc (non-Linux / restricted) — fail closed.
    }
  }

  /**
   * argv[0]'s BASENAME is the configured firecracker binary's basename,
   * or contains "firecracker" — i.e. the process was exec'd as the VMM
   * binary itself. Deliberately argv[0]-only (stricter than
   * {@link pidIsOurVmm}'s full-argv scan): the jail sweep pairs this gate
   * with a per-run identity match, and a full-argv scan would match any
   * process whose ARGUMENTS merely mention a firecracker path — the
   * `bun test …/modules/firecracker/…` runner included — turning the
   * sweep into a self-kill. The configured-basename branch keeps the
   * gate working when FIRECRACKER_BIN points at a renamed binary.
   */
  private async pidLooksLikeVmmBinary(pid: number): Promise<boolean> {
    try {
      const cmdline = await Bun.file(`/proc/${pid}/cmdline`).text();
      const argv0 = cmdline.split("\0")[0] ?? "";
      const base = argv0.split("/").pop() ?? "";
      return (
        base.includes("firecracker") || base === fcExecName(getFirecrackerEnv().FIRECRACKER_BIN)
      );
    } catch {
      return false; // Process already gone.
    }
  }

  /**
   * The `--id` value in a process's argv, or null. The jailer always
   * injects `--id <jailId>` into the firecracker argv it exec()s, so this
   * is a positive PER-RUN identity for jailed VMMs — immune to pid reuse
   * and to same-uid neighbours, unlike a bare uid match.
   */
  private async procJailArgvId(pid: number): Promise<string | null> {
    try {
      const argv = (await Bun.file(`/proc/${pid}/cmdline`).text()).split("\0");
      const flagIndex = argv.indexOf("--id");
      return flagIndex >= 0 ? (argv[flagIndex + 1] ?? null) : null;
    } catch {
      return null;
    }
  }

  /** readlink /proc/<pid>/root — the process's chroot; null when unreadable. */
  private async procRoot(pid: number): Promise<string | null> {
    try {
      return await readlink(`/proc/${pid}/root`);
    } catch {
      return null;
    }
  }

  /** SIGKILL a pid; returns whether the signal landed (false = already dead). */
  private killPid(pid: number): boolean {
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return false; // Already dead.
    }
  }

  /**
   * Scan /proc for firecracker VMMs (argv[0] gate) matching `predicate`,
   * SIGKILL each, and return the count killed. The predicate carries the
   * distinct per-run identity test (jailId/chroot vs under-base prefix);
   * this skeleton owns only the shared scan-gate-kill loop.
   */
  private async killMatchingVmms(predicate: (pid: number) => Promise<boolean>): Promise<number> {
    let killed = 0;
    for (const pid of await this.listProcPids()) {
      if (!(await this.pidLooksLikeVmmBinary(pid))) continue;
      if (!(await predicate(pid))) continue;
      if (this.killPid(pid)) killed++;
    }
    return killed;
  }

  /**
   * Kill a jailed run's VMM by JAIL identity: a process exec'd as the
   * firecracker binary (argv[0] gate — see pidLooksLikeVmmBinary) whose
   * jailer-injected `--id` IS the recorded jailId, or whose /proc root
   * IS the recorded chroot. Both are positive PER-RUN identities immune
   * to pid reuse. Deliberately NO bare-uid branch: a uid match alone
   * would false-kill an unrelated same-uid process (the jail uid range
   * being "reserved" is an operator promise, not a kernel guarantee),
   * and every jailed VMM carries the `--id` in its argv anyway.
   */
  private async sweepJailedVmm(state: RunStateFile): Promise<number> {
    // Contain the chrootPath match key exactly like the jail rm does: a
    // corrupted state.json chrootPath ("/", "/proc/1/root") would otherwise
    // widen the kill to VMMs OUTSIDE this daemon's jail base (procRoot="/"
    // matches every unjailed process). jailId stays a pure equality key
    // against the VMM's own argv — no path, so no containment needed there.
    const jailBase = jailChrootBase(getFirecrackerEnv().FIRECRACKER_DATA_DIR);
    const resolved = state.chrootPath !== undefined ? resolve(state.chrootPath) : null;
    const chrootPath = resolved !== null && resolved.startsWith(jailBase + sep) ? resolved : null;
    if (resolved !== null && chrootPath === null) {
      logger.warn("Orphan sweep: state.json chrootPath resolves outside the jail base — ignoring", {
        runId: state.runId,
        chrootPath: state.chrootPath,
        jailBase,
      });
    }
    const jailId = state.jailId ?? null;
    if (chrootPath === null && jailId === null) return 0;
    return this.killMatchingVmms(async (pid) => {
      const idMatch = jailId !== null && (await this.procJailArgvId(pid)) === jailId;
      const rootMatch = chrootPath !== null && (await this.procRoot(pid)) === chrootPath;
      return idMatch || rootMatch;
    });
  }

  /**
   * Jail-base sweep for residue with NO state file: any firecracker
   * whose /proc root points under OUR chroot base is positively this
   * host's jailed VMM (the base derives from this daemon's data dir,
   * and the host lock forbids a second daemon on it) — kill it, then
   * reclaim every leftover jail dir. Runs at boot only, when nothing
   * legitimate is live yet. Best-effort throughout.
   */
  private async sweepJailBase(): Promise<number> {
    const base = jailChrootBase(getFirecrackerEnv().FIRECRACKER_DATA_DIR);
    // Kill BEFORE reclaiming: removing a live VMM's chroot files would
    // only leak the process (it holds them open), never stop it.
    const killed = await this.killMatchingVmms(async (pid) => {
      const root = await this.procRoot(pid);
      return root !== null && root.startsWith(base + sep);
    });
    try {
      for (const dirent of await readdir(base, { withFileTypes: true })) {
        await rm(join(base, dirent.name), { recursive: true, force: true }).catch(() => {});
      }
    } catch {
      // Base absent — the jailer never ran on this host; nothing to reclaim.
    }
    return killed;
  }

  private async readConsoleTail(consolePath: string, bytes: number): Promise<string> {
    // Same byte-tail read as readFileTail, but collapses both the absent
    // (null) and unreadable (throw) cases to "" — callers here never need
    // to distinguish a missing console from an empty one.
    return (await this.readFileTail(consolePath, bytes).catch(() => null)) ?? "";
  }

  /**
   * The absolute path a console tail is archived at (phase 4). Sits beside
   * the runs directory — `<FIRECRACKER_DATA_DIR>/../console-archive` — so it
   * survives the per-run workspace deletion.
   */
  private consoleArchiveDir(): string {
    const fcEnv = getFirecrackerEnv();
    return join(resolve(fcEnv.FIRECRACKER_DATA_DIR), "..", "console-archive");
  }

  /**
   * Persist a console tail to the archive, then prune to the most recent
   * {@link CONSOLE_ARCHIVE_MAX_FILES}. Empty tails (a VM that never wrote a
   * console) are skipped. Caller wraps this so a failure only warns —
   * archiving must never fail a teardown.
   */
  private async archiveConsole(runId: string, tail: string): Promise<void> {
    if (tail.length === 0) return;
    const dir = this.consoleArchiveDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, `${runId}.log`), tail, { mode: 0o600 });
    await this.pruneConsoleArchive(dir);
  }

  /** Keep only the most recent {@link CONSOLE_ARCHIVE_MAX_FILES} `.log` files. */
  private async pruneConsoleArchive(dir: string): Promise<void> {
    let names: string[];
    try {
      const dirents = await readdir(dir, { withFileTypes: true });
      names = dirents.filter((d) => d.isFile() && d.name.endsWith(".log")).map((d) => d.name);
    } catch {
      return;
    }
    if (names.length <= CONSOLE_ARCHIVE_MAX_FILES) return;
    const withMtime = await Promise.all(
      names.map(async (name) => {
        try {
          return { name, mtimeMs: (await stat(join(dir, name))).mtimeMs };
        } catch {
          return { name, mtimeMs: 0 };
        }
      }),
    );
    withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs); // newest first
    for (const { name } of withMtime.slice(CONSOLE_ARCHIVE_MAX_FILES)) {
      await rm(join(dir, name), { force: true }).catch(() => {});
    }
  }

  /** Tail of a file, or `null` when it does not exist (an existing empty file is `""`). */
  private async readFileTail(path: string, bytes: number): Promise<string | null> {
    const file = Bun.file(path);
    if (!(await file.exists())) return null;
    const size = file.size;
    const from = Math.max(0, size - bytes);
    return await file.slice(from, size).text();
  }

  /**
   * The reason to log for a teardown: an explicit stamp from a kill path
   * wins; otherwise a VMM that exited non-zero without an intentional stop
   * crashed, regardless of the caller's cleanup intent.
   */
  private effectiveTeardownReason(vm: VmRecord, reason: TeardownReason): TeardownReason {
    if (vm.teardownReason) return vm.teardownReason;
    const code = vm.proc?.exitCode;
    if (!vm.stopping && code != null && code !== 0) return "crash";
    return reason;
  }

  /** Best-effort variant — for the pre-spawn (pid-less) write only. */
  private async writeStateFile(runDir: string, state: RunStateFile): Promise<void> {
    try {
      await this.writeStateFileStrict(runDir, state);
    } catch (err) {
      logger.warn("Failed to write firecracker run state file", {
        runId: state.runId,
        error: getErrorMessage(err),
      });
    }
  }

  /** Throwing variant — the post-spawn pid write must not be lost. */
  private async writeStateFileStrict(runDir: string, state: RunStateFile): Promise<void> {
    await writeFile(join(runDir, "state.json"), JSON.stringify(state), { mode: 0o600 });
  }

  /**
   * Deterministic root for this daemon's VMM API sockets: a short
   * per-data-dir path under tmpdir. Deterministic (not mkdtemp-random) so a
   * successor daemon can find and reclaim sockets a crashed predecessor
   * left behind (cleanupOrphans). Keyed by a hash of the resolved data dir
   * so two daemons with distinct data dirs never share a socket root; the
   * host lock already forbids two daemons on one data dir. Kept SHORT
   * (tmpdir + 12 hex) to stay under the AF_UNIX SUN_LEN cap.
   */
  private socketRoot(): string {
    const dataDir = resolve(getFirecrackerEnv().FIRECRACKER_DATA_DIR);
    const tag = new Bun.CryptoHasher("sha256").update(dataDir).digest("hex").slice(0, 12);
    return join(tmpdir(), `appstrate-fc-${tag}`);
  }

  /** Lazily create the deterministic 0700 API-socket directory. */
  private ensureSocketDir(): Promise<string> {
    // 0700 — only this uid may traverse it. A rejection must not stay
    // cached (it would permanently fail every future run over one transient
    // tmpdir hiccup) — clear and rethrow so the next boundary retries.
    this.socketDirPromise ??= (async () => {
      const dir = this.socketRoot();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return dir;
    })().catch((err: unknown) => {
      this.socketDirPromise = null;
      throw err;
    });
    return this.socketDirPromise;
  }

  /**
   * Single-orchestrator-per-host guard: two API processes on one host
   * would mutually sweep each other's live TAP devices (cleanupOrphans
   * reclaims every `afc*`) and collide on subnet indexes. Advisory
   * pidfile (O_EXCL create, stale-pid takeover) — not flock, but good
   * enough for the two-instance foot-gun it exists to catch.
   */
  private async acquireHostLock(dataDir: string): Promise<void> {
    const lockPath = join(dataDir, "orchestrator.pid");
    try {
      await writeFile(lockPath, String(process.pid), { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const raw = await Bun.file(lockPath)
        .text()
        .catch(() => "");
      const existingPid = Number.parseInt(raw.trim(), 10);
      if (Number.isInteger(existingPid) && existingPid > 0 && existingPid !== process.pid) {
        if (this.pidAlive(existingPid)) {
          throw new Error(
            `another Firecracker orchestrator (pid ${existingPid}) owns this host — ` +
              `two instances would sweep each other's TAP devices and collide on subnets`,
            // The EEXIST that brought us into this catch. The message above is
            // the diagnosis; the cause carries the path and errno behind it.
            { cause: err },
          );
        }
      }
      // Stale lock from a crashed predecessor — take over.
      await writeFile(lockPath, String(process.pid), { mode: 0o600 });
    }
    this.hostLockPath = lockPath;
  }

  private pidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM = alive but owned by another uid — still counts as alive.
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  /**
   * Console-size watchdog: the serial console appends unbounded (kernel +
   * supervisor + full workload stdout) — past the cap, the VM is killed
   * and the run fails with the killed semantics.
   */
  private startConsoleWatch(vm: VmRecord, maxBytes: number): void {
    const timer = setInterval(() => {
      void (async () => {
        let size: number;
        try {
          size = (await stat(vm.consolePath)).size;
        } catch {
          return; // Console not created yet / already reclaimed.
        }
        if (size <= maxBytes) return;
        clearInterval(timer);
        logger.error(
          "Firecracker console log exceeded FIRECRACKER_MAX_CONSOLE_BYTES — killing VM",
          {
            runId: vm.runId,
            size,
            maxBytes,
          },
        );
        // A runaway console is an abnormal, self-inflicted end — attribute
        // the eventual teardown as a crash, not a clean finalize.
        await this.killAbnormally(vm, "crash");
      })();
    }, this.consoleWatchIntervalMs);
    vm.consoleWatch = timer;
  }

  /**
   * Kill a VM nobody stopped (lifetime ceiling, runaway console): the
   * record is marked stopping with the reason its teardown reports, its
   * relay streams are cut, and the VMM is killed. The record stays until
   * the reaper or a stop tears it down.
   */
  private async killAbnormally(vm: VmRecord, reason: TeardownReason): Promise<void> {
    vm.stopping = true;
    vm.teardownReason = reason;
    vm.streams.abort();
    await this.killVm(vm, 0).catch(() => {});
  }

  private async readStateFile(runDir: string): Promise<RunStateFile | null> {
    try {
      const raw: unknown = JSON.parse(await Bun.file(join(runDir, "state.json")).text());
      if (typeof raw !== "object" || raw === null) return null;
      const obj = raw as Record<string, unknown>;
      if (typeof obj.runId !== "string" || typeof obj.tapDevice !== "string") return null;
      return {
        runId: obj.runId,
        tapDevice: obj.tapDevice,
        ...(typeof obj.pid === "number" ? { pid: obj.pid } : {}),
        ...(typeof obj.apiSocketPath === "string" ? { apiSocketPath: obj.apiSocketPath } : {}),
        // Jail identity (backward-tolerant: absent on pre-jailer state
        // files — the sweep then falls back to the argv identity).
        ...(typeof obj.jailId === "string" ? { jailId: obj.jailId } : {}),
        ...(typeof obj.jailUid === "number" ? { jailUid: obj.jailUid } : {}),
        ...(typeof obj.chrootPath === "string" ? { chrootPath: obj.chrootPath } : {}),
      };
    } catch {
      return null;
    }
  }
}
