// SPDX-License-Identifier: Apache-2.0

/**
 * The Docker resources of one sandbox, built by `DockerSandboxBackend`: the
 * run's isolated network, its workspace volume, its sidecar container, and the
 * image presence cache.
 */

import { getEnv } from "@appstrate/env";
import { pickOperatorSidecarEnv } from "@appstrate/runner-pi";
import type { WorkspaceHandle } from "@appstrate/core/platform-types";
import {
  RUNNER_USER,
  SIDECAR_WORKSPACE_PIN_PATH,
  sidecarContainerName,
  type SidecarLaunchSpec,
} from "@appstrate/core/sidecar-types";
import * as docker from "../docker.ts";
import { createNetworkWithPoolRetry } from "../docker-errors.ts";
import { logger } from "../../lib/logger.ts";
import { SIDECAR_MEMORY_BYTES, SIDECAR_NANO_CPUS } from "./constants.ts";
import { buildBaseSidecarEnv } from "./sidecar-env.ts";

/** The sidecar's control port inside its container (`/health`, `/mcp`, …). */
export const SIDECAR_CONTROL_PORT = 8080;
/** DNS alias of the sidecar on the run network. */
const SIDECAR_RUN_NETWORK_ALIAS = "sidecar";
/** Where a workspace volume is mounted, in every container that mounts it. */
export const WORKSPACE_MOUNT_PATH = "/workspace";

/** Images verified present in this process's lifetime. */
export class VerifiedImages {
  private readonly verified = new Set<string>();

  add(...images: readonly string[]): void {
    for (const image of images) this.verified.add(image);
  }

  /** Ensure every image not verified yet, then remember it. */
  async ensure(images: readonly string[]): Promise<void> {
    const missing = images.filter((image) => !this.verified.has(image));
    if (missing.length === 0) return;
    await Promise.all(missing.map((image) => docker.ensureImage(image)));
    this.add(...missing);
  }
}

/** A run's network, and its workspace volume when it has one. */
interface RunBoundary {
  networkId: string;
  networkName: string;
  /** `null` when the run was created without a workspace. */
  volumeName: string | null;
}

export function runNetworkName(runId: string): string {
  return `${docker.EXEC_NETWORK_PREFIX}${runId}`;
}

export function runVolumeName(runId: string): string {
  return `${docker.WORKSPACE_VOLUME_PREFIX}${runId}`;
}

/**
 * Label of a sandbox's run network: the absolute time, in whole seconds since
 * the epoch on the clock of the platform host that started it, past which the
 * sandbox must not run. On the network because it is the one object of the
 * sandbox that exists for its whole life: created first, removed last, and
 * the engine refuses to remove it while any container (a runner outliving
 * its sidecar included) is still attached.
 */
export const SANDBOX_DEADLINE_LABEL = "appstrate.deadline";

/**
 * Create the run's internal network, carrying the sandbox's `deadline`
 * ({@link SANDBOX_DEADLINE_LABEL}), and, when `workspace` is set, its
 * workspace volume. A partial create is torn down before the error is thrown.
 */
export async function createRunBoundary(
  runId: string,
  options: { workspace: boolean; deadline: number },
): Promise<RunBoundary> {
  const env = getEnv();
  const networkName = runNetworkName(runId);
  const volumeName = options.workspace ? runVolumeName(runId) : null;
  const useTmpfs = env.WORKSPACE_TMPFS_SIZE_MB > 0;

  // Create the per-run network + workspace volume in parallel — both
  // are independent Docker resources and either may hit pool/quota
  // pressure, so racing them shaves real ms off run boot. Network
  // creation retries on `address pool exhausted`; volume creation
  // pre-reaps any stale `appstrate-ws-<runId>` residue from a hard
  // crash so a name collision can't 409 on a quick-restart loop.
  //
  // `allSettled` (not `all`): with `all`, a reject on one branch
  // resolves the call while the *other* branch's already-created
  // resource is silently orphaned (reclaimed only by the next boot
  // sweep). Settle both, then on any failure tear down whichever
  // succeeded before rethrowing so a partial create leaks nothing.
  const [networkResult, volumeResult] = await Promise.allSettled([
    createNetworkWithPoolRetry(
      () =>
        docker.createNetwork(networkName, {
          internal: true,
          labels: {
            "appstrate.run": runId,
            [SANDBOX_DEADLINE_LABEL]: String(options.deadline),
          },
        }),
      () => docker.cleanupOrphanedNetworks(),
      logger,
    ),
    (async () => {
      // Pre-reap defends against the kill-9-then-immediate-restart
      // window where the previous teardown never ran. Force-remove any
      // zombie containers labelled with this runId first — Docker 409s on
      // `volume rm` while any container still references it, and a
      // leftover container would also collide on its name. The remove is
      // best-effort (404 swallowed).
      await docker.removeContainersByRun(runId).catch(() => {});
      if (volumeName === null) return;
      await docker.removeVolume(volumeName).catch(() => {});
      await docker.createVolume(volumeName, {
        labels: { "appstrate.run": runId },
        ...(useTmpfs
          ? {
              // `uid`/`gid` are kernel tmpfs mount options: ownership is
              // set at mount time for the runners' user ({@link RUNNER_USER}), so the
              // disk path's chown init container (below) is skipped
              // entirely on this branch — a full ephemeral-container
              // lifecycle (~150 ms) off the run-boot critical path.
              // `nosuid,nodev` hold for every container that mounts the
              // volume: a setuid file or a device node the model creates in
              // its workspace means nothing. Not `noexec`: runners execute
              // workspace scripts. A disk-backed volume takes no mount options.
              driverOpts: {
                type: "tmpfs",
                device: "tmpfs",
                o: `size=${env.WORKSPACE_TMPFS_SIZE_MB}m,uid=${RUNNER_USER.uid},gid=${RUNNER_USER.gid},nosuid,nodev`,
              },
            }
          : {}),
      });
    })(),
  ]);

  if (networkResult.status === "rejected" || volumeResult.status === "rejected") {
    // One side may have succeeded — reclaim it before propagating.
    await Promise.allSettled([
      networkResult.status === "fulfilled"
        ? docker.removeNetwork(networkResult.value)
        : Promise.resolve(),
      volumeResult.status === "fulfilled" && volumeName !== null
        ? docker.removeVolume(volumeName)
        : Promise.resolve(),
    ]);
    throw networkResult.status === "rejected"
      ? networkResult.reason
      : (volumeResult as PromiseRejectedResult).reason;
  }

  const networkId = networkResult.value;

  // Disk-backed volumes (WORKSPACE_TMPFS_SIZE_MB=0) still need the chown
  // init: Docker local named volumes default to root-owned on first
  // mount, which would block the runners' user ({@link RUNNER_USER},
  // contract-locked by the workspace volume tests in
  // apps/api/test/integration/services/docker-api.test.ts) from writing
  // to /workspace. A one-shot busybox container with the volume mounted
  // is the canonical pattern: portable across drivers, avoids baking
  // workspace setup into an image's startup path. The tmpfs branch (the
  // default) skips this — ownership is set via the volume's `uid`/`gid`
  // mount options at create time above.
  //
  // Subtle Docker quirk (disk path): `chown` against the mount-point
  // root only sticks across remounts when the volume has at least one
  // file inside (otherwise Docker resets the mount-point uid:gid from
  // the image's directory metadata on each subsequent mount). The
  // `touch /workspace/.appstrate-init` is the marker file that
  // pins the chown — small, predictable, hidden from discovery via the
  // leading dot.
  //
  // Failure handling: if the chown step throws (image missing, daemon
  // flake), tear down the freshly-created network + volume BEFORE
  // rethrowing so no half-initialised boundary leaks.
  if (volumeName !== null && !useTmpfs) {
    try {
      await docker.runEphemeralCommand({
        image: env.WORKSPACE_INIT_IMAGE,
        cmd: [
          "sh",
          "-c",
          `touch ${WORKSPACE_MOUNT_PATH}/.appstrate-init && chown ${RUNNER_USER.uid}:${RUNNER_USER.gid} ${WORKSPACE_MOUNT_PATH} ${WORKSPACE_MOUNT_PATH}/.appstrate-init`,
        ],
        binds: [`${volumeName}:${WORKSPACE_MOUNT_PATH}`],
        runId,
      });
    } catch (err) {
      await Promise.allSettled([docker.removeNetwork(networkId), docker.removeVolume(volumeName)]);
      throw err;
    }
  }

  return { networkId, networkName, volumeName };
}

/**
 * Docker socket gating invariant (host-escape boundary).
 *
 * The sidecar only needs the Docker socket + root when it has to reach the
 * engine: to spawn per-integration runner containers (the run declares ≥1
 * integration), or to serve a workspace through the engine's archive API on
 * the workspace holder (`servesWorkspace`). Otherwise it keeps the image's
 * locked-down default (`nobody:nobody`, no socket bind). Extracted as a pure
 * helper so the gating decision is unit-testable without a Docker daemon.
 *
 * Returns the `HostConfig`/`User` overrides to merge into the
 * `createContainer` options: the socket bind + `user: "0:0"` + the
 * low-port sysctl for the transparent egress plane when the engine is
 * needed, otherwise an empty object (defaults apply).
 */
export function sidecarSocketOverrides(
  spec: Pick<SidecarLaunchSpec, "integrations">,
  servesWorkspace = false,
): { binds: string[]; user: string; sysctls: Record<string, string> } | Record<string, never> {
  const hasIntegrations = spec.integrations !== undefined && spec.integrations.length > 0;
  return hasIntegrations || servesWorkspace
    ? {
        binds: ["/var/run/docker.sock:/var/run/docker.sock"],
        user: "0:0",
        // Let the sidecar bind :53/:443/:80 on the per-run bridge for
        // its transparent egress plane (DNS responder + SNI-passthrough).
        // Netns-scoped sysctl, not a capability: `CapDrop: ["ALL"]` stays.
        sysctls: { "net.ipv4.ip_unprivileged_port_start": "0" },
      }
    : {};
}

/**
 * Base URL the sidecar uses to reach the platform API: the platform's own
 * Docker network when it runs in a container (keeps traffic on the bridge),
 * else `PLATFORM_API_URL`, else `host.docker.internal` for local dev.
 */
async function resolveDockerPlatformApiUrl(): Promise<string> {
  const env = getEnv();
  const platformNetwork = await docker.detectPlatformNetwork();
  if (platformNetwork) return `http://${platformNetwork.hostname}:${env.PORT}`;
  if (env.PLATFORM_API_URL) return env.PLATFORM_API_URL;
  return `http://host.docker.internal:${env.PORT}`;
}

interface RunSidecarInput {
  runId: string;
  /** The run network the sidecar joins under {@link SIDECAR_RUN_NETWORK_ALIAS}. */
  runNetworkId: string;
  spec: SidecarLaunchSpec;
  /** Volume handle runners that opt in mount; absent when the run has no workspace. */
  workspace?: WorkspaceHandle;
  /** Platform-decided variables layered over the base sidecar env. */
  extraEnv?: Readonly<Record<string, string>>;
  /** Workspace volume mounted read-only at {@link SIDECAR_WORKSPACE_PIN_PATH}. */
  pinnedWorkspaceVolume?: string;
  /** Socket overrides from {@link sidecarSocketOverrides}. */
  socketOverrides: ReturnType<typeof sidecarSocketOverrides>;
}

interface RunSidecar {
  containerId: string;
  containerName: string;
  /** The platform's own network, `null` when the platform runs on the host. */
  platformNetwork: { networkId: string; hostname: string } | null;
}

/** Create, attach and start a run's sidecar container. */
export async function createRunSidecar(input: RunSidecarInput): Promise<RunSidecar> {
  const env = getEnv();
  // Resolve the egress network by name on every use (not a boot-time
  // cached ID): if it vanished mid-lifetime (`docker network prune`,
  // daemon restart, another Appstrate process), ensureNetwork recreates
  // it and the run proceeds instead of 404ing until an API restart.
  const [platformApiUrl, platformNetwork, egressNetworkId] = await Promise.all([
    resolveDockerPlatformApiUrl(),
    docker.detectPlatformNetwork(),
    docker.ensureNetwork(docker.EGRESS_NETWORK_NAME),
  ]);

  const sidecarEnv = buildBaseSidecarEnv({
    spec: input.spec,
    baseEnv: pickOperatorSidecarEnv(),
    port: String(SIDECAR_CONTROL_PORT),
    // RUN_ID lets the sidecar stamp `appstrate.run=<runId>`
    // on the integration runner containers it spawns, letting the
    // platform's orphan reaper match them back to the parent run.
    runId: input.runId,
    platformApiUrl,
    ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
  });
  // The sidecar selects its integration runtime purely from this var (no
  // auto-detection): a Docker sandbox spawns its integrations as containers.
  sidecarEnv.INTEGRATION_RUNTIME_ADAPTER = "docker";
  Object.assign(sidecarEnv, input.extraEnv);

  // Create the sidecar on the egress network (primary) so it has DNS +
  // internet, then connect it to the run network (internal) under its alias.
  //
  // When the run declares AFPS integrations, the sidecar needs to spawn
  // per-integration runner containers (`appstrate-mcp-runner-{node,python,
  // binary,bun,uv}`). It shells out to the Docker daemon via the mounted socket
  // + `docker-cli` baked into the sidecar image. Running as root is the
  // simplest portable way to access the socket (group GIDs vary across
  // hosts: Docker Desktop on macOS exposes a 0-owned socket, Linux a
  // `docker`-group one, rootless Docker uses the calling UID). It is only
  // granted when the engine is needed — otherwise the sidecar stays locked
  // down with the image's default `nobody:nobody`.
  // The platform process reaches the control port: in a container the sidecar
  // joins the platform's network, on the host the control port (and only it)
  // is published on `127.0.0.1`.
  const publish = platformNetwork === null;
  const binds = [
    ...("binds" in input.socketOverrides ? input.socketOverrides.binds : []),
    // `nocopy`: nothing of the sidecar image is copied into the volume.
    ...(input.pinnedWorkspaceVolume !== undefined
      ? [`${input.pinnedWorkspaceVolume}:${SIDECAR_WORKSPACE_PIN_PATH}:ro,nocopy`]
      : []),
  ];
  const containerId = await docker.createContainer(input.runId, sidecarEnv, {
    image: env.SIDECAR_IMAGE,
    adapterName: "sidecar",
    memory: SIDECAR_MEMORY_BYTES,
    nanoCpus: SIDECAR_NANO_CPUS,
    networkId: egressNetworkId,
    extraHosts: platformNetwork ? [] : ["host.docker.internal:host-gateway"],
    ...input.socketOverrides,
    ...(binds.length > 0 ? { binds } : {}),
    ...(publish ? { loopbackPublishedPorts: [SIDECAR_CONTROL_PORT] } : {}),
  });

  // Run network and, when the platform runs in a container, the platform's
  // own network. The attachments are independent Engine round trips, so they
  // overlap. (Every engine the Docker sandbox backend accepts, 29.7.1 and
  // newer, would also take them all on the create call: Engine API 1.44 did.)
  await Promise.all([
    docker.connectContainerToNetwork(input.runNetworkId, containerId, [SIDECAR_RUN_NETWORK_ALIAS]),
    ...(platformNetwork
      ? [docker.connectContainerToNetwork(platformNetwork.networkId, containerId)]
      : []),
  ]);

  // Start without blocking on `/health`: whoever talks to the sidecar first
  // drives a retrying handshake that absorbs ECONNREFUSED while the listener
  // is being wired and ENOTFOUND while the network alias propagates.
  await docker.startContainer(containerId);

  return {
    containerId,
    containerName: sidecarContainerName(input.runId),
    platformNetwork,
  };
}
