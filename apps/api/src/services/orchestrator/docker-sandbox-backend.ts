// SPDX-License-Identifier: Apache-2.0

/**
 * Docker sandbox backend. A sandbox is the run's internal network, its
 * sidecar, and when asked a workspace volume with a holder container that
 * mounts only that volume. There is no agent container: the loop runs in the
 * platform process and reaches the sidecar's control port.
 *
 * Every engine call takes its image, mounts, published ports and limits from
 * the platform's own configuration; the spec contributes the sandbox id (a
 * checked charset), the sidecar's launch values, the run size and the
 * lifetime (checked integers), and nothing else.
 *
 * The lifetime is enforced from the host, whatever the sidecar does: the run
 * network records the sandbox's deadline ({@link SANDBOX_DEADLINE_LABEL}), and
 * an expiry pass ({@link DockerSandboxBackend.expireSandboxes}) stops every
 * sandbox on the engine past it, every {@link EXPIRY_INTERVAL_MS} while the
 * backend is up and once in {@link DockerSandboxBackend.cleanupOrphans}.
 *
 * The engine must confine an archive to its destination (Docker Engine
 * 29.7.1 or newer): the workspace gateway writes a run's files through the
 * engine's archive API, into a workspace the runner changes concurrently.
 * `initialize()` asks the engine ({@link probeArchiveConfinement}) and fails,
 * with the detail for the operator's log, on one that does not prove it. No
 * sandbox starts until a probe has found the engine confining: the engine is
 * `unchecked` until a probe answers, then `confining` or `refused` by the last
 * answer (an escape or an unproven write both refuse). A probe that fails
 * without answering (an engine call that errors) changes nothing: before any
 * answer the engine stays unchecked, and an answer already given stands. The
 * verdict is this process's, taken at initialize: until an initialize succeeds
 * the background retry asks again, so an upgraded engine is accepted without a
 * restart; after it, replacing the engine under a running platform requires
 * restarting the platform. A refused start says
 * only that the engine has not met the requirement: its error becomes a run's,
 * which the run's readers see, and the detail is the operator's.
 */

import { getEnv } from "@appstrate/env";
import type {
  SandboxBackend,
  SandboxCleanupReport,
  SandboxHandle,
  SandboxStartSpec,
  WorkloadResources,
} from "@appstrate/core/platform-types";
import type { SidecarLaunchSpec, SidecarWorkspace } from "@appstrate/core/sidecar-types";
import { getErrorMessage } from "@appstrate/core/errors";
import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import * as docker from "../docker.ts";
import { logger } from "../../lib/logger.ts";
import { bounded } from "../../lib/bounded.ts";
import {
  SANDBOX_DEADLINE_LABEL,
  SIDECAR_CONTROL_PORT,
  VerifiedImages,
  WORKSPACE_MOUNT_PATH,
  createRunBoundary,
  createRunSidecar,
  runNetworkName,
  runVolumeName,
  sidecarSocketOverrides,
} from "./docker-run-resources.ts";
import { warnOnRuntimeImageRevisionDrift } from "./runtime-image-pair.ts";
import {
  dockerProbeEngine,
  probeArchiveConfinement,
  type ConfinementProbeEngine,
} from "./engine-confinement-probe.ts";

/** What the last probe that answered said of the engine, or that none has. */
type EngineCheck = "unchecked" | "confining" | "refused";

/** What `startSandbox` answers on an engine not found confining: no socket, no version. */
const ENGINE_NOT_READY_MESSAGE =
  "The sandbox backend is not ready: its Docker engine has not met the platform's requirements. " +
  "An administrator finds the detail in the platform's logs.";

/**
 * A sandbox id names containers, a network and a volume, and is a label value
 * and a URL path segment: run ids (`run_<uuid>`) and connect ids
 * (`connect_<hex>`) fit, nothing that could reach outside those names does.
 */
const SANDBOX_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function assertSandboxId(id: string): void {
  if (!SANDBOX_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid sandbox id ${JSON.stringify(id)}: expected 1-64 characters of [A-Za-z0-9_-], starting with a letter or digit.`,
    );
  }
}

/**
 * Margin past a recorded deadline before the expiry pass acts, in seconds. It
 * covers clock skew between the platform hosts sharing an engine (each writes
 * deadlines on its own wall clock, which NTP keeps within seconds) and the
 * sidecar's boot after the network is created (its own deadline counts from
 * its boot, so it falls a few seconds after the recorded one).
 */
const EXPIRY_MARGIN_SECONDS = 60;

/**
 * Time between expiry passes while the backend is up. A pass is one network
 * listing; a sandbox runs at most this plus the margin past its deadline.
 */
const EXPIRY_INTERVAL_MS = 30_000;

/** Expired sandboxes stopped at once in one pass. */
const EXPIRY_CONCURRENCY = 4;

/** How long `shutdown()` waits for an expiry pass in flight. */
const EXPIRY_SHUTDOWN_WAIT_MS = 5_000;

/**
 * Bound on each engine step of an expiry pass (the listing, one sandbox's
 * stop), so one hung call never holds the passes that follow. The same bound
 * as a run's own sandbox stop (`stopSandboxBounded`), which a stop here
 * outlasts: a 5 s SIGTERM grace and a few removals.
 */
const EXPIRY_CALL_TIMEOUT_MS = 15_000;

function checkedLifetime(seconds: number): number {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new Error(
      "Invalid sandbox lifetime: maxLifetimeSeconds must be a positive safe integer.",
    );
  }
  return seconds;
}

function checkedResources(resources: WorkloadResources): WorkloadResources {
  const { memoryBytes, nanoCpus } = resources;
  if (!Number.isSafeInteger(memoryBytes) || memoryBytes <= 0) {
    throw new Error("Invalid sandbox resources: memoryBytes must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(nanoCpus) || nanoCpus <= 0) {
    throw new Error("Invalid sandbox resources: nanoCpus must be a positive safe integer.");
  }
  return { memoryBytes, nanoCpus };
}

/**
 * The control URL of a sidecar published on the host: the one binding the
 * engine reports for the control port, which must be on `127.0.0.1`. Throws
 * when there is none, or when any binding is on another interface.
 */
function loopbackControlUrl(
  sandboxId: string,
  bindings: readonly docker.PublishedPortBinding[],
): string {
  const [binding] = bindings;
  const port = Number(binding?.hostPort);
  if (
    bindings.length !== 1 ||
    binding?.hostIp !== "127.0.0.1" ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535
  ) {
    throw new Error(
      `Sandbox ${sandboxId}: the Docker engine reports no port published on 127.0.0.1 for the ` +
        `sidecar's control port ${SIDECAR_CONTROL_PORT}/tcp (bindings: ${JSON.stringify(bindings)}). ` +
        `The platform runs on the host, so it reaches the sandbox only through that port.`,
    );
  }
  return `http://127.0.0.1:${port}`;
}

/** Whether this process runs in a Docker container: the engine creates `/.dockerenv` in each. */
const runsInContainer = () => Bun.file("/.dockerenv").exists();

export class DockerSandboxBackend implements SandboxBackend {
  /**
   * Images verified present in this process's lifetime. An optimisation only:
   * `createContainer` heals a pruned image by pulling it.
   */
  private readonly verifiedImages = new VerifiedImages();

  /** The periodic expiry passes, from the first `initialize()` to `shutdown()`. */
  private expiry: {
    timer: ReturnType<typeof setTimeout> | null;
    inFlight: Promise<unknown> | null;
    stopped: boolean;
  } | null = null;

  /** The engine's confinement as the probes found it; `startSandbox` runs only when `confining`. */
  private engineCheck: EngineCheck = "unchecked";

  /**
   * @param options.expiryIntervalMs Time between expiry passes (tests shorten it).
   * @param options.expiryCallTimeoutMs Bound on each engine step of a pass (tests shorten it).
   * @param options.probeEngine The engine calls of the confinement probe (tests replace them).
   * @param options.inContainer Whether this process runs in a container (tests replace it).
   */
  constructor(
    private readonly options: {
      expiryIntervalMs?: number;
      expiryCallTimeoutMs?: number;
      probeEngine?: ConfinementProbeEngine;
      inContainer?: () => Promise<boolean>;
    } = {},
  ) {}

  async initialize(): Promise<void> {
    // First, so the lifetimes are enforced even while an image pull fails.
    this.startExpiryPasses();
    const env = getEnv();
    // Before the pulls: a refused engine costs one probe per attempt, nothing more.
    await this.checkEngineConfinement(env.DOCKER_SOCKET);
    // The sidecar, the runner of the `pi` runtime (the sidecar starts it on
    // this same engine) and the init image of a disk-backed workspace, pulled
    // once off the first sandbox's critical path; the holder's empty image is
    // imported.
    const images = [env.SIDECAR_IMAGE, env.RUNNER_IMAGE_PI, env.WORKSPACE_INIT_IMAGE];
    const [platformNetwork] = await Promise.all([
      docker.detectPlatformNetwork(),
      ...images.map((image) => docker.ensureImage(image)),
      docker.ensureEmptyRootfsImage(),
      // The shared egress network, re-resolved by name on every use.
      docker.ensureNetwork(docker.EGRESS_NETWORK_NAME),
    ]);
    this.verifiedImages.add(...images);
    if (platformNetwork === null && (await (this.options.inContainer ?? runsInContainer)())) {
      // Without a shared network a sandbox's control port is published on the HOST's loopback,
      // which a container reaches only in host network mode: nothing here can tell that mode
      // from an undetected network, so this warns and every sandbox start says the rest.
      logger.warn(
        "The platform runs in a container whose Docker network was not detected: unless it uses " +
          "the host network, no sandbox will be reachable. Attach it to a user-defined network " +
          "and leave its hostname as Docker sets it.",
      );
    }
    // The same tag can name two builds (`:latest` rebuilt on one side only),
    // which the env's tag rule cannot see. Advisory: never blocks initialize.
    await warnOnRuntimeImageRevisionDrift({
      sidecarImage: env.SIDECAR_IMAGE,
      runnerImage: env.RUNNER_IMAGE_PI,
    });
  }

  /** Probe the engine and record its answer; throw, for the operator, unless it confines. */
  private async checkEngineConfinement(socket: string): Promise<void> {
    const engine = this.options.probeEngine ?? dockerProbeEngine;
    const outcome = await probeArchiveConfinement(engine);
    if (outcome.verdict === "confines") {
      this.engineCheck = "confining";
      return;
    }
    this.engineCheck = "refused";
    const version = await engine.readVersion().catch(() => "unknown");
    throw new Error(
      outcome.verdict === "escapes"
        ? `The Docker engine at ${socket} (Docker Engine ${version}) writes an archive entry through a link out ` +
            `of its destination (${outcome.escaped.join(", ")}); the Docker sandbox backend needs ` +
            `Docker Engine 29.7.1 or newer.`
        : `The Docker engine at ${socket} (Docker Engine ${version}) did not complete the engine check's write ` +
            `through a link (${outcome.reason}), so the platform cannot establish that it confines ` +
            `an archive to its destination; the Docker sandbox backend needs Docker Engine 29.7.1 ` +
            `or newer.`,
    );
  }

  /** Throw unless a probe has found the engine confining. */
  private assertEngineConfines(): void {
    if (this.engineCheck !== "confining") throw new Error(ENGINE_NOT_READY_MESSAGE);
  }

  async shutdown(): Promise<void> {
    // The egress network is durable infra shared with any other Appstrate
    // process on this engine: it stays.
    const expiry = this.expiry;
    if (!expiry) return;
    this.expiry = null;
    expiry.stopped = true;
    if (expiry.timer) clearTimeout(expiry.timer);
    if (expiry.inFlight) await bounded(expiry.inFlight, EXPIRY_SHUTDOWN_WAIT_MS);
  }

  /** One pass every interval, each after the previous ends; idempotent. The timer does not keep the process alive. */
  private startExpiryPasses(): void {
    if (this.expiry) return;
    const expiry: NonNullable<DockerSandboxBackend["expiry"]> = {
      timer: null,
      inFlight: null,
      stopped: false,
    };
    this.expiry = expiry;
    const schedule = (): void => {
      expiry.timer = setTimeout(tick, this.options.expiryIntervalMs ?? EXPIRY_INTERVAL_MS);
      expiry.timer.unref();
    };
    const tick = (): void => {
      expiry.timer = null;
      expiry.inFlight = this.expireSandboxes({ proceed: () => !expiry.stopped })
        .catch((err: unknown) => {
          logger.warn("A sandbox expiry pass failed", { error: getErrorMessage(err) });
        })
        .finally(() => {
          expiry.inFlight = null;
          if (!expiry.stopped) schedule();
        });
    };
    schedule();
  }

  /**
   * Stop, through {@link stopSandbox}, every sandbox on the engine whose
   * recorded deadline is more than {@link EXPIRY_MARGIN_SECONDS} past at
   * `now`, whoever started it: the deadline is what its starter asked for. A
   * sandbox with no deadline record is left alone. Returns how many were
   * stopped; never throws. The listing and each stop are bounded
   * ({@link EXPIRY_CALL_TIMEOUT_MS}); a stop that fails or runs past the bound
   * is retried next pass (its network, and so its record, is still there).
   * `labels` narrows the networks considered; no stop starts once `proceed`
   * answers false.
   */
  async expireSandboxes(
    options: { now?: number; labels?: string[]; proceed?: () => boolean } = {},
  ): Promise<number> {
    const { now = Date.now(), labels = [], proceed = () => true } = options;
    const timeoutMs = this.options.expiryCallTimeoutMs ?? EXPIRY_CALL_TIMEOUT_MS;
    let networks: Awaited<ReturnType<typeof docker.listNetworks>>;
    try {
      const listed = await bounded(
        docker.listNetworks([SANDBOX_DEADLINE_LABEL, ...labels]),
        timeoutMs,
      );
      if (listed === "timeout") {
        logger.warn("Listing the sandboxes' deadlines did not end in time", { timeoutMs });
        return 0;
      }
      networks = listed;
    } catch (err) {
      logger.warn("Could not list the sandboxes' deadlines", { error: getErrorMessage(err) });
      return 0;
    }
    const expired = networks.flatMap((network) => {
      const id = network.Labels["appstrate.run"];
      const raw = network.Labels[SANDBOX_DEADLINE_LABEL];
      const deadline = Number(raw);
      if (id === undefined || !SANDBOX_ID_PATTERN.test(id)) return [];
      if (raw === undefined || !/^\d+$/.test(raw) || !Number.isSafeInteger(deadline)) return [];
      return (deadline + EXPIRY_MARGIN_SECONDS) * 1000 <= now ? [{ id, deadline }] : [];
    });
    let stopped = 0;
    await mapWithConcurrency(expired, EXPIRY_CONCURRENCY, async ({ id, deadline }) => {
      if (!proceed()) return;
      logger.warn("Stopping a sandbox past its lifetime", {
        sandboxId: id,
        deadline: new Date(deadline * 1000).toISOString(),
      });
      try {
        if ((await bounded(this.stopSandbox(id), timeoutMs)) === "timeout") {
          logger.warn("A sandbox past its lifetime did not stop in time; retried next pass", {
            sandboxId: id,
            timeoutMs,
          });
          return;
        }
        stopped++;
      } catch (err) {
        logger.warn("Could not stop a sandbox past its lifetime", {
          sandboxId: id,
          error: getErrorMessage(err),
        });
      }
    });
    return stopped;
  }

  async ensureImages(images: readonly string[]): Promise<void> {
    await this.verifiedImages.ensure(images);
  }

  /**
   * The expiry pass once ({@link expireSandboxes}), then the engine-wide
   * sweep: exited containers, stale `created` ones (a holder only once no
   * container of its sandbox runs), then networks and volumes no container
   * holds. A running sandbox within its lifetime is never touched: other
   * instances may share this engine, and each stops its own by id.
   */
  async cleanupOrphans(): Promise<SandboxCleanupReport> {
    const expired = await this.expireSandboxes();
    const { networks, volumes } = await docker.cleanupOrphanedContainers();
    return { sandboxes: expired + networks, workspaces: volumes };
  }

  /**
   * Every id with a running container: the sidecar, and also a runner or
   * an init container still running after its sidecar exited, which
   * {@link stopSandbox} removes with the rest. A workspace holder is never
   * started, so a sandbox whose containers have all exited is left to
   * {@link cleanupOrphans}.
   */
  async listSandboxes(): Promise<readonly string[]> {
    return docker.listRunningRunIds();
  }

  async startSandbox(spec: SandboxStartSpec): Promise<SandboxHandle> {
    this.assertEngineConfines();
    assertSandboxId(spec.id);
    const resources = spec.resources === null ? null : checkedResources(spec.resources);
    const lifetime = checkedLifetime(spec.maxLifetimeSeconds);
    const env = getEnv();

    try {
      const boundary = await createRunBoundary(spec.id, {
        workspace: spec.workspace,
        deadline: Math.floor(Date.now() / 1000) + lifetime,
      });

      // The workspace and the run size the sidecar gets are the ones decided
      // here, never a value the caller put in the launch spec: the workspace
      // names the container whose archive API the sidecar drives.
      const launch: SidecarLaunchSpec = { ...spec.sidecar };
      delete launch.workspace;
      delete launch.runnerResources;

      let workspace: SidecarWorkspace | undefined;
      if (boundary.volumeName !== null) {
        const holderId = await docker.createWorkspaceHolder(
          spec.id,
          boundary.volumeName,
          WORKSPACE_MOUNT_PATH,
        );
        workspace = {
          kind: "docker-archive",
          container: holderId,
          volume: boundary.volumeName,
          root: WORKSPACE_MOUNT_PATH,
        };
        launch.workspace = workspace;
      }
      if (resources !== null) launch.runnerResources = resources;
      // The sidecar keeps its own deadline too; the host's expiry pass is what
      // holds when the sidecar does not.
      launch.maxLifetimeSeconds = lifetime;

      const sidecar = await createRunSidecar({
        runId: spec.id,
        runNetworkId: boundary.networkId,
        spec: launch,
        // The sidecar runs for exactly the sandbox's life, so its read-only
        // mount keeps the workspace volume mounted whether or not a runner is.
        ...(boundary.volumeName !== null
          ? {
              workspace: { kind: "volume" as const, name: boundary.volumeName },
              pinnedWorkspaceVolume: boundary.volumeName,
            }
          : {}),
        // The runner image of the `pi` runtime, which the sidecar starts.
        extraEnv: { RUNNER_IMAGE_PI: env.RUNNER_IMAGE_PI },
        socketOverrides: sidecarSocketOverrides(launch, workspace !== undefined),
      });

      // In a container the platform shares a network with the sidecar and
      // resolves it by container name; on the host it reaches the loopback port.
      const controlUrl = sidecar.platformNetwork
        ? `http://${sidecar.containerName}:${SIDECAR_CONTROL_PORT}`
        : loopbackControlUrl(
            spec.id,
            await docker.readPublishedPortBindings(sidecar.containerId, SIDECAR_CONTROL_PORT),
          );
      return { id: spec.id, controlUrl };
    } catch (err) {
      await this.stopSandbox(spec.id).catch((stopErr) => {
        logger.warn("Could not tear down a sandbox whose start failed", {
          sandboxId: spec.id,
          error: getErrorMessage(stopErr),
        });
      });
      throw err;
    }
  }

  /**
   * Stop first, with the sidecar's SIGTERM grace, so it drains and starts no
   * runner after the listing below; then remove every container of the
   * sandbox (sidecar, its runners, the holder) before the network and the
   * volume they hold. An id with nothing on the engine is a no-op: every
   * listing comes back empty and every removal answers 404, which succeeds.
   */
  async stopSandbox(id: string): Promise<void> {
    assertSandboxId(id);
    await docker.stopContainersByRun(id);
    await docker.removeContainersByRun(id);
    const results = await Promise.allSettled([
      docker.removeNetwork(runNetworkName(id)),
      docker.removeVolume(runVolumeName(id)),
    ]);
    const failures = results.flatMap((r) =>
      r.status === "rejected" ? [getErrorMessage(r.reason)] : [],
    );
    if (failures.length > 0) {
      throw new Error(`Sandbox ${id} was not fully removed: ${failures.join("; ")}`);
    }
  }
}
