// SPDX-License-Identifier: Apache-2.0

import { hostname } from "node:os";
import { logger } from "../lib/logger.ts";
import { getEnv } from "@appstrate/env";
import {
  classifyDockerNetworkError,
  createContainerWithImagePull,
  DockerContainerDisappearedError,
} from "./docker-errors.ts";
import { sidecarContainerName } from "@appstrate/core/sidecar-types";
import { SIGTERM_GRACE_SECONDS } from "./orchestrator/constants.ts";

const DOCKER_SOCKET = getEnv().DOCKER_SOCKET;
const DOCKER_API_TIMEOUT_MS = 30_000;

/**
 * PID ceiling for agent/sidecar containers — a fork-bomb bound, not a tunable.
 *
 * It was reachable as a `createContainer` option fed by
 * `WorkloadResources.pidsLimit`, but nothing ever set that field
 * (`run-limits.ts` resolves only memory and cpu), so this value was always the
 * effective policy. Stated once here rather than hidden behind a `??` on a
 * parameter with no producer. The image-pin holder containers use a much
 * tighter literal at their own call site — they run one `sleep`.
 */
const AGENT_CONTAINER_PIDS_LIMIT = 256;

/**
 * Naming prefix for per-run isolation networks. The docker sandbox backend creates
 * `${EXEC_NETWORK_PREFIX}${runId}` for every run, and the cleanup helpers
 * match on this prefix to reclaim orphans from crashed runs. Kept in one
 * place so creator and cleaner can never drift apart — a mismatch would
 * silently leak networks until the address pool is exhausted.
 */
export const EXEC_NETWORK_PREFIX = "appstrate-exec-";

/**
 * Naming prefix for per-run shared workspace volumes. The docker sandbox backend
 * creates `${WORKSPACE_VOLUME_PREFIX}${runId}` alongside the per-run
 * isolation network so the sandbox's sidecar and any opt-in local-server
 * runner containers can share a filesystem under `/workspace`. Same
 * shape as `EXEC_NETWORK_PREFIX` so the orphan reaper logic stays
 * symmetric across the two resource types.
 */
export const WORKSPACE_VOLUME_PREFIX = "appstrate-ws-";

/**
 * Name of the shared egress network sidecars attach to for DNS + internet
 * access. Durable infrastructure: it is
 * resolved **by name at use time** (`ensureNetwork`), never removed by
 * `shutdown()` nor by the boot orphan sweep — several API processes may
 * share one Docker daemon (dev server + integration test app, blue/green
 * deploys), and any of them deleting the network breaks every run of the
 * others until their cached state is refreshed. Docker itself
 * refuses to delete a network with attached endpoints, but the network is
 * empty between runs, so a name-based sweep still races; the only safe
 * policy is to never delete it at all.
 */
export const EGRESS_NETWORK_NAME = "appstrate-egress";

// Support both unix socket (/var/run/docker.sock) and TCP (http://host:port).
// Bun supports fetch() with unix: option for Unix sockets.
// Pass timeoutMs=false for long-running calls (streamLogs, waitForExit).
const DOCKER_TCP = DOCKER_SOCKET.startsWith("http://") || DOCKER_SOCKET.startsWith("https://");

async function assertDockerOk(
  res: Response,
  operation: string,
  allowedStatuses: number[] = [],
): Promise<void> {
  if (res.ok || allowedStatuses.includes(res.status)) return;
  const body = await res.text();
  // Promote known pool-exhaustion failures on network creation to a typed
  // error so the sandbox backend can trigger opportunistic cleanup + retry
  // before surfacing the raw Docker body to the user.
  if (operation.startsWith("create network")) {
    const typed = classifyDockerNetworkError(res.status, body);
    if (typed) throw typed;
  }
  throw new Error(`Docker ${operation} failed: ${res.status} ${body}`);
}

async function dockerFetch(
  path: string,
  options: RequestInit = {},
  timeoutMs: number | false = DOCKER_API_TIMEOUT_MS,
): Promise<Response> {
  const url = DOCKER_TCP ? `${DOCKER_SOCKET}${path}` : `http://localhost${path}`;
  return fetch(url, {
    ...options,
    ...(DOCKER_TCP ? {} : { unix: DOCKER_SOCKET }),
    ...(timeoutMs !== false && { signal: AbortSignal.timeout(timeoutMs) }),
  });
}

/**
 * Check if an image exists locally. One inspect, never a pull — the warmer
 * needs "present or not" as a distinct answer from `ensureImage`.
 */
async function imageExists(image: string): Promise<boolean> {
  const res = await dockerFetch(`/images/${encodeURIComponent(image)}/json`);
  return res.ok;
}

/**
 * Read an image's config labels (`Config.Labels` from `GET /images/{ref}/json`).
 *
 * Returns `{}` when the image is absent locally or carries no labels — the
 * single caller (runtime-image pair drift check) treats "no stamp" and "no
 * image" identically: neither is evidence of a mismatch, and neither is worth
 * failing a boot over.
 */
export async function readImageLabels(image: string): Promise<Record<string, string>> {
  const res = await dockerFetch(`/images/${encodeURIComponent(image)}/json`);
  if (!res.ok) return {};
  const body = (await res.json()) as { Config?: { Labels?: Record<string, string> | null } };
  return body.Config?.Labels ?? {};
}

/** Image fetches (pulls, imports) in flight, keyed by image reference. See {@link pullImage}. */
const inFlightImageFetches = new Map<string, Promise<void>>();

/** Join the fetch of `image` in flight, or start it with `fetchImage`. */
function coalesceImageFetch(image: string, fetchImage: () => Promise<void>): Promise<void> {
  const joined = inFlightImageFetches.get(image);
  if (joined) return joined;
  // Registered before the first await point so a synchronous burst of
  // callers all join this flight instead of starting their own.
  const flight = fetchImage().finally(() => inFlightImageFetches.delete(image));
  inFlightImageFetches.set(image, flight);
  return flight;
}

/**
 * Consume an image-creation response fully: the engine streams JSON progress
 * lines, always under a 200, and reports a failure as `{"error":"..."}` in the
 * stream. Throws with the last error, prefixed by `failure`.
 */
async function consumeImageProgress(res: Response, failure: string): Promise<void> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let lastError: string | undefined;
  for await (const chunk of res.body) {
    const text = decoder.decode(chunk, { stream: true });
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.error) lastError = msg.error;
      } catch {
        // not JSON, ignore
      }
    }
  }
  if (lastError) {
    throw new Error(`${failure}: ${lastError}`);
  }
}

/**
 * Pull an image from registry. Waits for the pull to complete.
 * Docker pull API streams JSON progress — we consume it fully before resolving.
 *
 * Concurrent pulls of the same reference are coalesced: after a host image
 * prune, every queued run misses at once and would otherwise open its own
 * progress stream for the same layer set (the daemon deduplicates the actual
 * layer downloads, but not the streams or the waits).
 */
export function pullImage(image: string): Promise<void> {
  return coalesceImageFetch(image, () => pullImageUncoalesced(image));
}

async function pullImageUncoalesced(image: string): Promise<void> {
  logger.info("Pulling Docker image", { image });

  const res = await dockerFetch(
    `/images/create?fromImage=${encodeURIComponent(image)}`,
    { method: "POST" },
    120_000, // pulls can be slow
  );

  await assertDockerOk(res, `pull image ${image}`);
  // Errors (e.g. "manifest unknown") arrive in the stream.
  await consumeImageProgress(res, `Failed to pull image ${image}`);

  logger.info("Docker image pulled", { image });
}

/**
 * Ensure an image is available locally. Pulls from registry only if missing.
 * Safe for locally-built images (skips pull if already present).
 */
export async function ensureImage(image: string): Promise<void> {
  if (await imageExists(image)) return;
  await pullImage(image);
}

const EMPTY_ROOTFS_REPOSITORY = "appstrate-empty-rootfs";
const EMPTY_ROOTFS_TAG = "local";

/**
 * The image every workspace holder is created from: an empty root file system
 * the engine imports from an empty tar, never pulled from a registry. A path
 * the engine resolves in a holder (a symlink planted in the workspace) then
 * finds nothing but the workspace volume and the engine's own empty
 * placeholders (`/etc/hostname`, `/dev`, …).
 */
export const EMPTY_ROOTFS_IMAGE = `${EMPTY_ROOTFS_REPOSITORY}:${EMPTY_ROOTFS_TAG}`;

/** An empty tar archive: two 512-byte zero blocks. */
const EMPTY_TAR = new Uint8Array(1024);

async function importEmptyRootfsImageUncoalesced(): Promise<void> {
  const res = await dockerFetch(
    `/images/create?fromSrc=-&repo=${EMPTY_ROOTFS_REPOSITORY}&tag=${EMPTY_ROOTFS_TAG}`,
    { method: "POST", headers: { "Content-Type": "application/x-tar" }, body: EMPTY_TAR },
  );
  await assertDockerOk(res, `import image ${EMPTY_ROOTFS_IMAGE}`);
  await consumeImageProgress(res, `Failed to import image ${EMPTY_ROOTFS_IMAGE}`);
  logger.info("Docker image imported", { image: EMPTY_ROOTFS_IMAGE });
}

/**
 * (Re)import {@link EMPTY_ROOTFS_IMAGE}. Concurrent callers join one import;
 * importing again under the same name only moves the tag, so a second import
 * (another process, or after the first settled) is harmless.
 */
function importEmptyRootfsImage(): Promise<void> {
  return coalesceImageFetch(EMPTY_ROOTFS_IMAGE, importEmptyRootfsImageUncoalesced);
}

/** Import {@link EMPTY_ROOTFS_IMAGE} unless the engine already has it. */
export async function ensureEmptyRootfsImage(): Promise<void> {
  if (await imageExists(EMPTY_ROOTFS_IMAGE)) return;
  await importEmptyRootfsImage();
}

/**
 * Naming prefix for runtime-image **pin** containers — long-lived, do-nothing
 * holders whose only job is to be a container that references a runtime image.
 *
 * `docker image prune -a` (and every janitor built on it: Coolify's automated
 * cleanup, `docker system prune`, disk-pressure sweeps) deletes any image no
 * container references. Runtime images are referenced only WHILE a run is in
 * flight, so on an idle host they are prune bait — and the next run then pays
 * a multi-hundred-MB pull on its boot critical path, which is exactly what
 * blows the provisioning budget.
 *
 * This is the Docker-engine equivalent of containerd's
 * `io.cri-containerd.pinned` image label (moby has no image-pin concept, and
 * prune filters are set by whoever invokes prune — not by us — so a label on
 * the image would not help). A referencing container is the one thing every
 * prune implementation respects.
 *
 * Deliberately NOT labelled `appstrate.managed=true`: that label means "per-run
 * resource, safe to reap" and {@link cleanupOrphanedContainers} force-removes
 * everything carrying it at boot. Pins are durable infra, same class as
 * {@link EGRESS_NETWORK_NAME}.
 */
export const IMAGE_PIN_PREFIX = "appstrate-imagepin-";

/** Image a pin holds — informational (`docker ps --filter`); the spec label decides drift. */
const IMAGE_PIN_IMAGE_LABEL = "appstrate.pin.image";

/** Label carrying the fingerprint of the container config a pin was created from. */
const IMAGE_PIN_SPEC_LABEL = "appstrate.pin.spec";

interface PinInspectResult {
  id: string;
  spec: string;
  running: boolean;
}

async function inspectPinContainer(name: string): Promise<PinInspectResult | null> {
  const res = await dockerFetch(`/containers/${encodeURIComponent(name)}/json`);
  if (res.status === 404) return null;
  await assertDockerOk(res, `inspect pin container ${name}`);
  const data = (await res.json()) as {
    Id: string;
    State?: { Running?: boolean };
    Config?: { Labels?: Record<string, string> };
  };
  return {
    id: data.Id,
    // Read the pin's own label, not the inspected config: Docker rewrites
    // `Config.Image` to a digest in some versions, which would make every
    // reconcile pass think the pin drifted and recreate it forever.
    spec: data.Config?.Labels?.[IMAGE_PIN_SPEC_LABEL] ?? "",
    running: data.State?.Running === true,
  };
}

/**
 * Reconcile one pin container for `image` under the stable slot name
 * `${IMAGE_PIN_PREFIX}${slot}`. Idempotent and convergent: a pin already
 * created from this exact spec and running is left alone; one whose spec drifted
 * (image tag or pin config) is replaced, so pins never lag behind what the
 * platform launches.
 *
 * Returns `"unchanged"` (live pin matches), `"created"` (no live pin held the
 * image: absent or stopped) or `"replaced"` (a live pin's spec drifted).
 */
export async function ensureImagePin(
  image: string,
  slot: string,
): Promise<"unchanged" | "created" | "replaced"> {
  const name = `${IMAGE_PIN_PREFIX}${slot}`;

  const config = {
    Image: image,
    // Override whatever the image declares — a pin must never run the real
    // runtime. `sleep infinity` is available in every runtime image we ship
    // (busybox/coreutils); a pin that fails to start still holds the image
    // reference, so a missing `sleep` degrades rather than breaks.
    Entrypoint: ["sleep"],
    Cmd: ["infinity"],
    // A pin runs `sleep`, so the image's HEALTHCHECK would probe a process
    // that isn't there.
    Healthcheck: { Test: ["NONE"] },
    HostConfig: {
      // No network, no privileges, minimal resources: this process must be
      // incapable of doing anything except existing.
      NetworkMode: "none",
      Memory: 32 * 1024 * 1024,
      PidsLimit: 8,
      SecurityOpt: ["no-new-privileges"],
      CapDrop: ["ALL"],
      AutoRemove: false,
      // Survive daemon/host restarts — an unpinned window after a reboot is
      // exactly when a nightly janitor would strike.
      RestartPolicy: { Name: "unless-stopped" },
    },
  };
  // Fingerprint the whole config, image included, so any change converges.
  const spec = new Bun.CryptoHasher("sha256").update(JSON.stringify(config)).digest("hex");

  const existing = await inspectPinContainer(name);

  if (existing && existing.spec === spec && existing.running) return "unchanged";

  if (existing) {
    // Stale spec, or right spec but not running. Not-running still pins the
    // image against `image prune`, but NOT against `container prune`, which
    // reaps stopped containers wholesale — so converge on "running" either way.
    await removeContainer(existing.id).catch(() => {});
  }

  const body = {
    ...config,
    Labels: {
      "appstrate.role": "image-pin",
      "appstrate.pin.slot": slot,
      [IMAGE_PIN_IMAGE_LABEL]: image,
      [IMAGE_PIN_SPEC_LABEL]: spec,
    },
  };

  const res = await createContainerWithImagePull(
    () =>
      dockerFetch(`/containers/create?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    () => pullImage(image),
    { warn: (msg, data) => logger.warn(msg, { ...data, image, pin: name }) },
  );
  await assertDockerOk(res, `create image pin ${name}`);
  const created = (await res.json()) as { Id: string };
  await startContainer(created.Id);

  // A running pin reaching here necessarily had a drifted spec.
  return existing?.running ? "replaced" : "created";
}

interface CreateContainerOptions {
  image: string;
  adapterName: string;
  memory?: number;
  nanoCpus?: number;
  networkId?: string;
  networkAlias?: string;
  extraHosts?: string[];
  labels?: Record<string, string>;
  /**
   * Docker `HostConfig.Binds` entries (`/host/path:/container/path[:ro]`).
   * Used by the sidecar to receive the host's Docker socket so it can
   * `docker run` per-integration runner containers. Empty by
   * default for every other workload.
   */
  binds?: string[];
  /**
   * Override `User` set in the image. Used by the sidecar to run as
   * root only when it has Docker socket access — keeps the default
   * `USER nobody:nobody` image directive intact for every other path.
   */
  user?: string;
  /**
   * Namespaced `HostConfig.Sysctls` entries. Used by the sidecar to get
   * `net.ipv4.ip_unprivileged_port_start=0` so its transparent egress
   * plane can bind :53/:443/:80 inside its own netns despite the
   * unconditional `CapDrop: ["ALL"]` — a netns-scoped knob, granting no
   * capability. Empty by default for every other workload.
   */
  sysctls?: Record<string, string>;
  /**
   * Container TCP ports published on the host's loopback interface only
   * (`127.0.0.1`), each on a port the engine chooses. Read the chosen port back
   * with {@link readPublishedPortBindings}. Nothing is published by default.
   */
  loopbackPublishedPorts?: readonly number[];
}

/**
 * Name of the `adapterName` container of run `runId` — the one {@link createContainer} gives it.
 * The sidecar's is {@link sidecarContainerName}, which the sidecar derives itself to check `Host`.
 */
function runContainerName(adapterName: string, runId: string): string {
  if (adapterName === "sidecar") return sidecarContainerName(runId);
  return `appstrate-${adapterName}-${runId}`;
}

export async function createContainer(
  runId: string,
  envVars: Record<string, string>,
  options: CreateContainerOptions,
): Promise<string> {
  const containerName = runContainerName(options.adapterName, runId);

  const env = Object.entries(envVars).map(([k, v]) => `${k}=${v}`);
  const published = options.loopbackPublishedPorts ?? [];

  const networkingConfig: Record<string, unknown> = {};
  if (options.networkId && options.networkAlias) {
    networkingConfig[options.networkId] = {
      Aliases: [options.networkAlias],
    };
  } else if (options.networkId) {
    networkingConfig[options.networkId] = {};
  }

  const body = {
    Image: options.image,
    Env: env,
    Tty: false,
    ...(published.length > 0
      ? { ExposedPorts: Object.fromEntries(published.map((port) => [`${port}/tcp`, {}])) }
      : {}),
    HostConfig: {
      ...(published.length > 0
        ? {
            PortBindings: Object.fromEntries(
              published.map((port) => [`${port}/tcp`, [{ HostIp: "127.0.0.1", HostPort: "" }]]),
            ),
          }
        : {}),
      Memory: options.memory ?? 1024 * 1024 * 1024,
      NanoCpus: options.nanoCpus ?? 2_000_000_000,
      SecurityOpt: ["no-new-privileges"],
      CapDrop: ["ALL"],
      // Fixed, not caller-supplied: the `WorkloadResources.pidsLimit` that
      // could have overridden it never had a producer — `run-limits.ts` sets
      // only memory and cpu — so this default WAS the policy. It belongs next
      // to those two if the limits ever become per-plan; until then, one place.
      PidsLimit: AGENT_CONTAINER_PIDS_LIMIT,
      AutoRemove: false,
      NetworkMode: options.networkId ?? "bridge",
      ExtraHosts: options.extraHosts ?? [],
      ...(options.binds && options.binds.length > 0 ? { Binds: options.binds } : {}),
      ...(options.sysctls && Object.keys(options.sysctls).length > 0
        ? { Sysctls: options.sysctls }
        : {}),
    },
    ...(options.user ? { User: options.user } : {}),
    NetworkingConfig: {
      EndpointsConfig: Object.keys(networkingConfig).length > 0 ? networkingConfig : undefined,
    },
    Labels: {
      "appstrate.run": runId,
      "appstrate.adapter": options.adapterName,
      "appstrate.managed": "true",
      ...options.labels,
    },
  };

  // The Engine API never pulls on create, so a host image prune between runs
  // would otherwise fail every run until this process restarts.
  const res = await createContainerWithImagePull(
    () =>
      dockerFetch(`/containers/create?name=${containerName}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    () => pullImage(options.image),
    { warn: (msg, data) => logger.warn(msg, { ...data, image: options.image, runId }) },
  );

  await assertDockerOk(res, `create ${options.adapterName} container`);

  const data = (await res.json()) as { Id: string };
  return data.Id;
}

export async function startContainer(containerId: string): Promise<void> {
  const res = await dockerFetch(`/containers/${containerId}/start`, {
    method: "POST",
  });

  // 304 = already started
  await assertDockerOk(res, "start container", [304]);
}

/** One host binding of a published container port, as the engine reports it. */
export interface PublishedPortBinding {
  hostIp: string;
  hostPort: string;
}

/**
 * The host bindings the engine reports for `containerPort/tcp` of a started
 * container (`NetworkSettings.Ports`). Empty when the port is not published.
 */
export async function readPublishedPortBindings(
  containerId: string,
  containerPort: number,
): Promise<PublishedPortBinding[]> {
  const res = await dockerFetch(`/containers/${encodeURIComponent(containerId)}/json`);
  await assertDockerOk(res, "inspect published ports");
  const data = (await res.json()) as {
    NetworkSettings?: {
      Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | null;
    };
  };
  const bindings = data.NetworkSettings?.Ports?.[`${containerPort}/tcp`] ?? [];
  return bindings.map((b) => ({ hostIp: b.HostIp ?? "", hostPort: b.HostPort ?? "" }));
}

/**
 * `appstrate.adapter` value of a workspace holder: a container created (never
 * started) that mounts one workspace volume and nothing else, so the engine's
 * archive API can read and write the workspace in that container's scope.
 */
const WORKSPACE_HOLDER_ADAPTER = "workspace-holder";

/**
 * Create the workspace holder of run `runId` from {@link EMPTY_ROOTFS_IMAGE}:
 * `volumeName` mounted at `mountPath`, no environment, no network, no
 * capability, a read-only root, and never started. An image the engine no
 * longer has (pruned) is imported again. Returns its id.
 */
export async function createWorkspaceHolder(
  runId: string,
  volumeName: string,
  mountPath: string,
): Promise<string> {
  const body = {
    Image: EMPTY_ROOTFS_IMAGE,
    // The engine refuses to create a container with no command ("no command
    // specified"); the holder is never started, so it names a path that does
    // not exist in the empty image.
    Entrypoint: ["/appstrate-holder-never-started"],
    Cmd: [],
    Env: [],
    Tty: false,
    NetworkDisabled: true,
    HostConfig: {
      NetworkMode: "none",
      Binds: [`${volumeName}:${mountPath}`],
      ReadonlyRootfs: true,
      Memory: 16 * 1024 * 1024,
      PidsLimit: 1,
      SecurityOpt: ["no-new-privileges"],
      CapDrop: ["ALL"],
      AutoRemove: false,
    },
    Labels: {
      "appstrate.run": runId,
      "appstrate.adapter": WORKSPACE_HOLDER_ADAPTER,
      "appstrate.managed": "true",
    },
  };
  const name = runContainerName(WORKSPACE_HOLDER_ADAPTER, runId);
  const res = await createContainerWithImagePull(
    () =>
      dockerFetch(`/containers/create?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    importEmptyRootfsImage,
    { warn: (msg, data) => logger.warn(msg, { ...data, image: EMPTY_ROOTFS_IMAGE, runId }) },
  );
  await assertDockerOk(res, "create workspace holder container");
  const data = (await res.json()) as { Id: string };
  return data.Id;
}

export async function* streamLogs(
  containerId: string,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  // Do NOT pass `signal` to dockerFetch — Bun's unix-socket fetch does not
  // handle AbortSignal reliably. We use Promise.race below instead.
  const res = await dockerFetch(
    `/containers/${containerId}/logs?follow=true&stdout=true&stderr=true&timestamps=false`,
    { method: "GET" },
    false, // Long-running streaming — no timeout
  );

  await assertDockerOk(res, "stream logs");

  if (!res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let remainder = new Uint8Array(0);

  // Race each reader.read() against an abort promise so the loop exits
  // immediately on cancellation (Bun's reader.cancel() hangs on unix sockets).
  type ReadResult = ReturnType<typeof reader.read> extends Promise<infer R> ? R : never;
  const done = { done: true as const, value: undefined } as ReadResult;
  const abortPromise = signal
    ? new Promise<ReadResult>((resolve) => {
        if (signal.aborted) return resolve(done);
        signal.addEventListener("abort", () => resolve(done), { once: true });
      })
    : null;

  try {
    while (true) {
      const { done: eof, value } = abortPromise
        ? await Promise.race([reader.read(), abortPromise])
        : await reader.read();

      if (eof) break;

      // Prepend any leftover bytes from the previous chunk
      let raw: Uint8Array;
      if (remainder.length > 0) {
        const combined = new Uint8Array(remainder.length + value.length);
        combined.set(remainder, 0);
        combined.set(value, remainder.length);
        raw = combined;
        remainder = new Uint8Array(0);
      } else {
        raw = value;
      }

      // Docker multiplexed stream format:
      // Each frame has an 8-byte header: [stream_type(1), 0, 0, 0, size(4)]
      let offset = 0;

      while (offset < raw.length) {
        // Partial header — save for next chunk
        if (offset + 8 > raw.length) {
          remainder = raw.slice(offset);
          break;
        }

        // Read frame header
        const size =
          (raw[offset + 4]! << 24) |
          (raw[offset + 5]! << 16) |
          (raw[offset + 6]! << 8) |
          raw[offset + 7]!;

        offset += 8;

        // Partial body — save header + partial body for next chunk
        if (offset + size > raw.length) {
          remainder = raw.slice(offset - 8);
          break;
        }

        buffer += decoder.decode(raw.slice(offset, offset + size), { stream: true });
        offset += size;
      }

      // Yield complete lines
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (line.trim()) yield line;
      }
    }

    // Yield remaining buffer
    if (buffer.trim()) yield buffer;
  } finally {
    // On abort a reader.read() may still be in-flight — skip releaseLock
    // (it throws if a read is pending). The reader/body will be GC'd.
    if (!signal?.aborted) reader.releaseLock();
  }
}

export async function waitForExit(containerId: string): Promise<number> {
  // PATCH (local) — bypass Docker's POST /wait which is blocking long-running.
  // Bun's fetch with unix: option has an internal headers timeout (~5 min) that
  // can't be disabled via signal:undefined or globalThis.fetch replacement.
  // Polling /containers/{id}/json keeps each fetch short (< 30s dockerFetch
  // timeout) and avoids the wall entirely. The CPU cost of polling is
  // negligible compared to the cost of agent runs failing at 5 min.
  //
  // Adaptive backoff: start at 50ms and double up to a 2s cap. Short-lived
  // containers (e.g. the workspace-chown init container on every run start)
  // resolve in one or two cheap inspects instead of eating a fixed 2s sleep,
  // while long-lived containers converge to the previous 2s cadence.
  let delayMs = 50;
  const maxDelayMs = 2000;
  while (true) {
    const res = await dockerFetch(`/containers/${containerId}/json`);
    if (!res.ok) {
      // Container removed mid-poll. Its exit status is unrecoverable, so
      // report the disappearance instead of inventing one — see
      // DockerContainerDisappearedError.
      if (res.status === 404) throw new DockerContainerDisappearedError(containerId);
      await assertDockerOk(res, "inspect container during waitForExit");
    }
    const data = (await res.json()) as { State?: { Status?: string; ExitCode?: number } };
    const status = data.State?.Status;
    if (status === "exited") return data.State?.ExitCode ?? 0;
    // "removing" and "dead" are the daemon taking the container away: the
    // ExitCode they carry is the removal's own SIGKILL (137), not the
    // process's outcome. The 404 that follows would say the same thing.
    if (status === "removing" || status === "dead") {
      throw new DockerContainerDisappearedError(containerId);
    }
    await new Promise((r) => setTimeout(r, delayMs));
    delayMs = Math.min(delayMs * 2, maxDelayMs);
  }
}

export async function removeContainer(containerId: string): Promise<void> {
  const res = await dockerFetch(`/containers/${containerId}?force=true&v=true`, {
    method: "DELETE",
  });

  await assertDockerOk(res, "remove container", [404]);
}

export async function stopContainer(containerId: string): Promise<void> {
  const res = await dockerFetch(`/containers/${containerId}/stop?t=${SIGTERM_GRACE_SECONDS}`, {
    method: "POST",
  });

  await assertDockerOk(res, "stop container", [304, 404]);
}

/**
 * One row of `GET /containers/json`. `State` is the lifecycle word
 * (`running`, `created`, `exited`, `dead`, `paused`, `restarting`,
 * `removing`) — NOT the nested object that `/containers/{id}/json`
 * returns under the same key.
 */
interface ListedContainer {
  Id: string;
  State: string;
  Created: number;
  Labels: Record<string, string> | null;
}

/**
 * List containers carrying every one of `labels`. Throws on a Docker-side
 * failure — callers that prefer to degrade rather than propagate say so
 * explicitly at the call site.
 *
 * Without `all`, Docker lists ONLY running containers: a `created` or
 * `exited` row is invisible to the default listing. Every caller that
 * reasons about residue must therefore pass `all: true`.
 */
async function listContainers(
  labels: string[],
  options: { all?: boolean } = {},
): Promise<ListedContainer[]> {
  const filters = JSON.stringify({ label: labels });
  const query = `${options.all ? "all=true&" : ""}filters=${encodeURIComponent(filters)}`;
  const res = await dockerFetch(`/containers/json?${query}`);
  await assertDockerOk(res, "list containers");
  return (await res.json()) as ListedContainer[];
}

/**
 * Force-remove containers in parallel, returning how many actually went
 * away. `removeContainer` treats 404 as success, so a container someone
 * else reaped first still counts — the postcondition is "gone", not
 * "removed by us".
 */
async function removeContainers(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const results = await Promise.allSettled(ids.map((id) => removeContainer(id)));
  return results.filter((r) => r.status === "fulfilled").length;
}

/** Label set identifying every per-run resource of a single run. */
function runLabels(runId: string): string[] {
  return [`appstrate.run=${runId}`, "appstrate.managed=true"];
}

/**
 * Stop all containers belonging to a run, identified by label.
 * Returns "stopped" if any containers were found, "not_found" otherwise.
 */
export async function stopContainersByRun(runId: string): Promise<"stopped" | "not_found"> {
  const containers = await listContainers(runLabels(runId)).catch(() => []);
  if (containers.length === 0) return "not_found";
  await Promise.allSettled(containers.map((c) => stopContainer(c.Id)));
  return "stopped";
}

/**
 * Force-remove every container labelled with `appstrate.run=<runId>`
 * (including stopped/dead rows kept by `AutoRemove: false`). Used by
 * the sandbox backend's pre-reap to evict zombies still holding a
 * workspace volume open before `removeVolume` is attempted on a
 * quick-restart loop — Docker 409s on attached volumes, so the volume
 * pre-reap is a no-op until the zombie is gone.
 *
 * Unlike the daemon-wide sweep in {@link cleanupOrphanedContainers} this
 * removes regardless of container state: the `runId` came from the caller's
 * own database, which IS the ownership proof the sweep lacks.
 */
export async function removeContainersByRun(runId: string): Promise<number> {
  const containers = await listContainers(runLabels(runId), { all: true }).catch(() => []);
  return removeContainers(containers.map((c) => c.Id));
}

/**
 * The distinct `appstrate.run` ids of the running managed containers, whoever
 * created them (another instance sharing this engine included). Throws on a
 * Docker-side failure.
 */
export async function listRunningRunIds(): Promise<string[]> {
  const running = await listContainers(["appstrate.managed=true"]);
  const runIds = new Set<string>();
  for (const container of running) {
    const runId = container.Labels?.["appstrate.run"];
    if (runId !== undefined) runIds.add(runId);
  }
  return [...runIds];
}

// --- Docker Network operations ---

export async function createNetwork(
  name: string,
  options?: { internal?: boolean; labels?: Record<string, string> },
): Promise<string> {
  const res = await dockerFetch("/networks/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Name: name,
      CheckDuplicate: true,
      Internal: options?.internal ?? false,
      ...(options?.labels ? { Labels: options.labels } : {}),
    }),
  });

  await assertDockerOk(res, `create network ${name}`);

  const data = (await res.json()) as { Id: string };
  return data.Id;
}

/**
 * The networks carrying every one of `labels` (`key` or `key=value`), with
 * their labels. Throws on a Docker-side failure.
 */
export async function listNetworks(
  labels: string[],
): Promise<Array<{ Id: string; Name: string; Labels: Record<string, string> }>> {
  const filters = encodeURIComponent(JSON.stringify({ label: labels }));
  const res = await dockerFetch(`/networks?filters=${filters}`);
  await assertDockerOk(res, "list networks");
  const networks = (await res.json()) as Array<{
    Id: string;
    Name: string;
    Labels: Record<string, string> | null;
  }>;
  return networks.map((n) => ({ Id: n.Id, Name: n.Name, Labels: n.Labels ?? {} }));
}

/**
 * Resolve a network to its ID, creating it if it doesn't exist.
 *
 * This is the single access path for durable infra networks (the shared
 * `appstrate-egress`): resolving **by name at use time** instead of caching
 * an ID at boot means the platform self-heals when the network disappears
 * under a live process — `docker network prune`, a daemon restart, or a
 * concurrent Appstrate instance tearing it down. The next run simply
 * recreates it instead of failing every container create with
 * `network <staleId> not found` until the API is restarted.
 *
 * Inspect-first keeps the steady-state cost to one GET (the network exists
 * for the process's entire lifetime after the first run). The loop absorbs
 * both races: two processes creating concurrently (409 duplicate → re-
 * inspect picks up the winner's network) and inspect/create interleaving
 * with an external delete. Three attempts is plenty — each iteration
 * requires an external actor to flip the network's existence in a
 * millisecond window; genuine failures (pool exhaustion, daemon down)
 * throw immediately via `assertDockerOk`.
 */
export async function ensureNetwork(name: string): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const inspect = await dockerFetch(`/networks/${encodeURIComponent(name)}`);
    if (inspect.ok) {
      const data = (await inspect.json()) as { Id: string };
      return data.Id;
    }
    await assertDockerOk(inspect, `inspect network ${name}`, [404]);

    const create = await dockerFetch("/networks/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ Name: name, CheckDuplicate: true }),
    });
    if (create.ok) {
      const data = (await create.json()) as { Id: string };
      return data.Id;
    }
    // 409 = a concurrent creator won the race — loop back to inspect and
    // adopt their network. Anything else (pool exhausted, daemon error) is
    // a real failure and throws with the pool-exhaustion classification.
    await assertDockerOk(create, `create network ${name}`, [409]);
  }
  throw new Error(`Docker ensure network ${name} failed: inspect/create raced 3 times`);
}

export async function connectContainerToNetwork(
  networkId: string,
  containerId: string,
  aliases?: string[],
): Promise<void> {
  const body: Record<string, unknown> = { Container: containerId };
  if (aliases && aliases.length > 0) {
    body.EndpointConfig = { Aliases: aliases };
  }

  const res = await dockerFetch(`/networks/${networkId}/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  await assertDockerOk(res, "connect container to network");
}

/** Remove a network by id or by name. A network that is already gone is a success. */
export async function removeNetwork(network: string): Promise<void> {
  const res = await dockerFetch(`/networks/${encodeURIComponent(network)}`, {
    method: "DELETE",
  });

  await assertDockerOk(res, "remove network", [404]);
}

// --- Docker Volume operations ---

/**
 * Create a Docker named volume scoped to a single run. The volume backs
 * a sandbox's workspace and (when opt-in via the integration's
 * `_meta["dev.appstrate/workspace"]`) on per-integration runner
 * containers. Always carries `appstrate.run=<runId>` +
 * `appstrate.managed=true` labels so the orphan reaper can reclaim
 * volumes leaked by crashed runs.
 *
 * `driverOpts` lets the sandbox backend request a tmpfs-backed volume
 * (`{ type: "tmpfs", device: "tmpfs", o: "size=512m" }`) in production
 * where workspace contents are ephemeral and RAM-backed cleanup is
 * desirable. Plain local-driver volumes are the default.
 */
export async function createVolume(
  name: string,
  options?: {
    labels?: Record<string, string>;
    driver?: string;
    driverOpts?: Record<string, string>;
  },
): Promise<string> {
  const labels: Record<string, string> = {
    "appstrate.managed": "true",
    ...(options?.labels ?? {}),
  };

  const res = await dockerFetch("/volumes/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Name: name,
      Driver: options?.driver ?? "local",
      DriverOpts: options?.driverOpts ?? {},
      Labels: labels,
    }),
  });

  await assertDockerOk(res, `create volume ${name}`);

  const data = (await res.json()) as { Name: string };
  return data.Name;
}

/**
 * Remove a Docker volume by name. Returns silently on 404 (already gone)
 * and 409 (still in use — Docker refuses to delete attached volumes,
 * caller is responsible for ensuring no container references it).
 */
export async function removeVolume(name: string): Promise<void> {
  const res = await dockerFetch(`/volumes/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });

  await assertDockerOk(res, "remove volume", [404, 409]);
}

/**
 * List + remove orphaned per-run workspace volumes (`appstrate-ws-*`).
 * Safe to call mid-operation: Docker refuses to delete volumes that
 * still have containers attached, so live runs are untouched. Used by
 * the boot-time orphan sweep alongside `cleanupOrphanedNetworks`.
 */
export async function cleanupOrphanedVolumes(): Promise<number> {
  return removeVolumesMatching((name) => name.startsWith(WORKSPACE_VOLUME_PREFIX));
}

/**
 * Run a short-lived container synchronously and clean it up. Used by
 * the sandbox backend for init steps that don't fit the long-lived
 * sidecar lifecycle: setting volume ownership, pre-warming a
 * mount, etc. Auto-removes on exit; surfaces a non-zero exit code as
 * a typed error so callers can fail the run rather than silently
 * proceeding with a half-initialised volume.
 *
 * Pull-on-miss is left to the caller (call `ensureImage` first if the
 * image isn't guaranteed present) — most call sites use a baked-in
 * tiny image (busybox/alpine) that's pre-pulled at boot.
 */
export async function runEphemeralCommand(options: {
  image: string;
  cmd: string[];
  binds?: string[];
  runId?: string;
  /**
   * Ceiling on the post-pull lifecycle (create + start + wait).
   * Defaults to 60s — short enough to fail a stuck init before it
   * blocks the sandbox start. The preceding `ensureImage` pull is NOT
   * bounded by this (Docker's pull has no abort handle here); a cold
   * pull eats into the budget so `wait` may get 0ms and time out
   * immediately, but the pull itself runs to completion or its own
   * failure.
   */
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  await ensureImage(options.image);
  // Start the clock AFTER the (unbounded) pull so a cold pull doesn't
  // silently consume the create+start+wait budget.
  const deadline = Date.now() + timeoutMs;

  const createRes = await dockerFetch("/containers/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Image: options.image,
      Cmd: options.cmd,
      Tty: false,
      HostConfig: {
        // AutoRemove deliberately OFF — Docker removes the container
        // the moment its main process exits, racing the `waitForExit`
        // poll (which inspects /containers/<id>/json every 2s). Without
        // the container row, the poll sees 404 and can only report the
        // container as disappeared — failing a clean `true` invocation.
        // We remove explicitly after `waitForExit` resolves so the
        // exit code is always observable.
        AutoRemove: false,
        SecurityOpt: ["no-new-privileges"],
        CapDrop: ["ALL"],
        // chown needs CHOWN cap restored — narrow grant for the init
        // step; runEphemeralCommand has only one caller today (the
        // workspace-volume init), so this stays trivially auditable.
        // If more callers appear with different cap needs, surface
        // `capAdd` through the options.
        CapAdd: ["CHOWN", "FOWNER"],
        ...(options.binds && options.binds.length > 0 ? { Binds: options.binds } : {}),
      },
      Labels: {
        "appstrate.managed": "true",
        "appstrate.adapter": "ephemeral",
        ...(options.runId ? { "appstrate.run": options.runId } : {}),
      },
    }),
  });
  await assertDockerOk(createRes, "create ephemeral container");
  const { Id: containerId } = (await createRes.json()) as { Id: string };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const startRes = await dockerFetch(`/containers/${containerId}/start`, {
      method: "POST",
    });
    await assertDockerOk(startRes, "start ephemeral container");

    const remaining = deadline - Date.now();
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `Ephemeral container ${options.image} timed out after ${timeoutMs}ms (cmd: ${options.cmd.join(" ")})`,
            ),
          ),
        Math.max(remaining, 0),
      );
    });
    const exitCode = await Promise.race([waitForExit(containerId), timeoutPromise]);
    if (exitCode !== 0) {
      throw new Error(
        `Ephemeral container ${options.image} exited with code ${exitCode} (cmd: ${options.cmd.join(" ")})`,
      );
    }
  } finally {
    // Clear the timeout so a resolved-on-exit call doesn't keep a timer
    // (and the event loop) alive until the deadline, and always clean
    // up the container — even on non-zero exit the caller sees the
    // throw and we leave no leak behind.
    if (timer) clearTimeout(timer);
    await removeContainer(containerId).catch(() => {});
  }
}

async function removeVolumesMatching(predicate: (name: string) => boolean): Promise<number> {
  const res = await dockerFetch("/volumes");
  if (!res.ok) return 0;

  const data = (await res.json()) as { Volumes?: Array<{ Name: string }> | null };
  const volumes = data.Volumes ?? [];
  const targets = volumes.filter((v) => predicate(v.Name));
  if (targets.length === 0) return 0;

  const results = await Promise.allSettled(targets.map((v) => removeVolume(v.Name)));
  return results.filter((r) => r.status === "fulfilled").length;
}

// --- Orphaned container cleanup ---

/**
 * Can the daemon-wide sweep reclaim this container?
 *
 * `appstrate.managed=true` marks a per-run resource but says NOTHING about
 * WHICH instance owns it: every Appstrate process on the host — a second
 * `bun run dev` from another worktree, the new container of a rolling
 * redeploy that boots before the old one is drained — writes the same label.
 * A sweep keyed on that label alone would force-remove live agents and
 * sidecars out from under a sibling instance mid-run, and the victim's
 * `waitForExit` would report the disappearance as exit code 137.
 *
 * So the sweep reclaims only what it can prove is finished, without needing
 * to prove ownership:
 *
 * - `exited` / `dead` — inert. Docker's own prune reclaims these.
 * - `created` — created but never started. Docker's prune reclaims these
 *   too, unconditionally; we additionally require it to be older than the
 *   run boot deadline, because a sibling caught between `createWorkload`
 *   and `startWorkload` is legitimately in this state for a few hundred
 *   milliseconds. Past `RUN_BOOT_DEADLINE_SECONDS` the platform's own
 *   liveness contract says no run may still be provisioning, so the row is
 *   abandoned by definition. Without this branch such a container leaks
 *   forever: `POST /stop` on it returns 304 and leaves it `created`, so no
 *   stop-then-sweep sequence can ever make it terminal, and it keeps a
 *   network endpoint attached — which in turn blocks the orphan-network
 *   reclaim.
 * - everything else (`running`, `paused`, `restarting`, `removing`, plus
 *   any state a future Engine adds) — preserved. Docker's prune spares
 *   these as well.
 *
 * Runs this instance DOES own are not this pass's job: the boot sequence
 * stops them by id first (`listOrphanRunIds` → `stopByRunId`), which turns
 * them into `exited` rows that the next branch here reclaims.
 *
 * A workspace holder ({@link WORKSPACE_HOLDER_ADAPTER}) is `created` for the
 * whole life of its sandbox, so age alone says nothing about it: it is spared
 * while a container of its run is `running` (its sidecar, on whichever
 * instance hosts the run), and reclaimed by the `created` rule once none is.
 */
function isReclaimableContainer(
  container: Pick<ListedContainer, "State" | "Created" | "Labels">,
  now: number,
  runningRuns: ReadonlySet<string>,
): boolean {
  if (container.State === "exited" || container.State === "dead") return true;
  if (container.State !== "created") return false;
  const runId = container.Labels?.["appstrate.run"];
  if (
    container.Labels?.["appstrate.adapter"] === WORKSPACE_HOLDER_ADAPTER &&
    runId !== undefined &&
    runningRuns.has(runId)
  ) {
    return false;
  }
  const ageMs = now - container.Created * 1000;
  return ageMs > getEnv().RUN_BOOT_DEADLINE_SECONDS * 1000;
}

/**
 * Reclaim the containers carrying every one of `labels` that
 * {@link isReclaimableContainer} judges finished, as seen at `now`. Returns how
 * many went away.
 */
export async function reclaimFinishedContainers(
  labels: string[],
  now: number = Date.now(),
): Promise<number> {
  const managed = await listContainers(labels, { all: true });
  const runningRuns = new Set<string>();
  for (const container of managed) {
    const runId = container.Labels?.["appstrate.run"];
    if (container.State === "running" && runId !== undefined) runningRuns.add(runId);
  }
  // Partitioned in ONE pass against ONE clock reading: evaluating the
  // predicate twice would let a `created` container that crosses the boot
  // deadline between the two reads fall out of both halves.
  const reclaimable: ListedContainer[] = [];
  const preserved: ListedContainer[] = [];
  for (const container of managed) {
    (isReclaimableContainer(container, now, runningRuns) ? reclaimable : preserved).push(container);
  }

  const containerCount = await removeContainers(reclaimable.map((c) => c.Id));

  // Anything preserved belongs to a live sibling instance, or to a workload
  // this instance cannot account for. Either way it is now invisible to the
  // reaper, so say so — a silent skip would read as "nothing to clean".
  if (preserved.length > 0) {
    logger.info("Preserved non-terminal managed containers during orphan sweep", {
      count: preserved.length,
      containers: preserved.map((c) => ({
        id: c.Id.slice(0, 12),
        state: c.State,
        runId: c.Labels?.["appstrate.run"],
      })),
    });
  }

  return containerCount;
}

export async function cleanupOrphanedContainers(): Promise<{
  containers: number;
  networks: number;
  volumes: number;
}> {
  const containerCount = await reclaimFinishedContainers(["appstrate.managed=true"]);

  // Clean up orphaned networks by listing Docker networks directly.
  // This catches networks that leaked when containers were already removed
  // (crash, kill -9, Docker auto-cleanup) but their network persisted.
  const networkCount = await cleanupOrphanedNetworks();

  // Workspace volumes leak in the same way networks do — a run that
  // exits hard before its sandbox is stopped
  // leaves the named volume behind. Reap after the container sweep so
  // Docker's "volume in use" check (409) doesn't refuse the delete.
  const volumeCount = await cleanupOrphanedVolumes();

  return { containers: containerCount, networks: networkCount, volumes: volumeCount };
}

/**
 * Remove orphan per-run networks (`appstrate-exec-*`) without touching the
 * shared infra networks — {@link EGRESS_NETWORK_NAME} is durable and never
 * swept (a second API process booting against the same daemon would
 * delete it out from under the first one's live runs). Safe to call
 * mid-operation: Docker refuses to delete networks that still have attached
 * endpoints (live runs), so only truly abandoned networks from crashed runs
 * get reclaimed. Called from the boot sweep and as the opportunistic
 * recovery path when `createNetwork` hits address-pool exhaustion —
 * reclaiming even one orphan is often enough to unblock the retry.
 */
export async function cleanupOrphanedNetworks(): Promise<number> {
  return removeNetworksMatching((name) => name.startsWith(EXEC_NETWORK_PREFIX));
}

async function removeNetworksMatching(predicate: (name: string) => boolean): Promise<number> {
  const res = await dockerFetch("/networks");
  if (!res.ok) return 0;

  const networks = (await res.json()) as Array<{ Id: string; Name: string }>;
  const targets = networks.filter((n) => predicate(n.Name));
  if (targets.length === 0) return 0;

  const results = await Promise.allSettled(targets.map((n) => removeNetwork(n.Id)));
  return results.filter((r) => r.status === "fulfilled").length;
}

// --- Platform network auto-detection ---

let platformNetworkCache: { networkId: string; hostname: string } | null | undefined;

/**
 * Detect the Docker network the platform container is connected to.
 * Uses os.hostname() (Docker sets hostname = container ID prefix) to inspect
 * ourselves and find the first non-default-bridge network.
 * Returns null when running outside Docker (local dev).
 * A 5xx, a transport error or an unreadable body throws uncached,
 * so an outage at boot is retried rather than falling back to `PLATFORM_API_URL`
 * / host-gateway for the process lifetime. Any other status is
 * definitive (404 = not a container, 401/403 = proxy ACL): null is cached.
 */
export async function detectPlatformNetwork(): Promise<{
  networkId: string;
  hostname: string;
} | null> {
  if (platformNetworkCache !== undefined) return platformNetworkCache;

  const containerName = hostname();
  const res = await dockerFetch(`/containers/${containerName}/json`);

  if (res.status >= 500) {
    throw new Error(`Docker inspect of the platform container failed: HTTP ${res.status}`);
  }
  if (!res.ok) {
    if (res.status !== 404) {
      logger.warn(
        "Could not inspect the platform container — falling back to PLATFORM_API_URL / host-gateway",
        { status: res.status },
      );
    }
    platformNetworkCache = null;
    return null;
  }

  const data = (await res.json()) as {
    Config?: { Hostname?: string };
    NetworkSettings?: {
      Networks?: Record<
        string,
        { NetworkID?: string; Aliases?: string[] | null; IPAddress?: string; Gateway?: string }
      >;
    };
  };

  // Find the first non-default network (skip "bridge" and "host")
  const DEFAULT_NETWORKS = new Set(["bridge", "host", "none"]);
  for (const [name, info] of Object.entries(data.NetworkSettings?.Networks ?? {})) {
    if (DEFAULT_NETWORKS.has(name) || !info.NetworkID) continue;

    // Use the first alias or fall back to the container hostname
    const dnsName = info.Aliases?.[0] ?? data.Config?.Hostname ?? containerName;

    platformNetworkCache = { networkId: info.NetworkID, hostname: dnsName };
    logger.info("Detected platform Docker network", {
      network: name,
      networkId: info.NetworkID,
      hostname: dnsName,
    });
    return platformNetworkCache;
  }

  platformNetworkCache = null;
  return null;
}

/** Test-only: forget the cached detection result. */
export function _resetPlatformNetworkCacheForTesting(): void {
  platformNetworkCache = undefined;
}
