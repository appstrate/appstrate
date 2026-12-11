// SPDX-License-Identifier: Apache-2.0

/**
 * `firecracker` sandbox backend — a {@link SandboxBackend} that owns no VM
 * itself: it asks a remote `appstrate-runner` daemon, which runs the
 * Firecracker engine on a KVM host, for one microVM per sandbox, and
 * reaches each sandbox's sidecar control port through the daemon's relay.
 *
 * The wire protocol lives in `./runner/protocol.ts` (single source of
 * truth for both sides). The control URL a start returns is this platform
 * process's loopback forwarder (`./control-forwarder.ts`), which adds the
 * daemon bearer and dials the daemon's socket or port: the URL's consumers
 * send only the sidecar's per-run token.
 */

import type {
  SandboxBackend,
  SandboxCleanupReport,
  SandboxHandle,
  SandboxStartSpec,
} from "@appstrate/core/platform-types";
import { getErrorMessage } from "@appstrate/core/errors";
import { releaseVersion } from "@appstrate/core/image-ref";
import { logger } from "../../lib/logger.ts";
import { getVersionInfo } from "../../lib/version.ts";
import { getRemoteEnv, type RemoteRunnerEnv } from "./remote-env.ts";
import { startControlForwarder, type ControlForwarder } from "./control-forwarder.ts";
import type { RelayFetch } from "./runner/relay.ts";
import {
  RUNNER_ROUTES,
  RUNNER_PROTOCOL_VERSION,
  SANDBOX_ID_RE,
  errorResponseSchema,
  healthResponseSchema,
  listSandboxesResponseSchema,
  reapResponseSchema,
} from "./runner/protocol.ts";

/** Default per-request timeout of a daemon call. */
const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * A start allocates host resources, builds the config drive and spawns the
 * VMM — seconds on a warm host, more on a cold page cache.
 */
const START_TIMEOUT_MS = 120_000;
/** Authority of every request over the daemon's Unix socket (ignored by the dial). */
const UNIX_ORIGIN = "http://appstrate-runner";

/** Extract `{ error }` from a non-2xx body, falling back to the status. */
async function readErrorMessage(res: Response): Promise<string> {
  try {
    const parsed = errorResponseSchema.safeParse(await res.json());
    if (parsed.success) return parsed.data.error;
  } catch {
    // Non-JSON error body (proxy HTML page, empty body) — keep the status.
  }
  return `HTTP ${res.status}`;
}

/**
 * A daemon call that did not succeed. `status` is the daemon's answer, or
 * `undefined` when none arrived (unreachable, timed out, connection lost).
 * The message carries no host path, no address and no header value: a
 * failed start becomes the run's error, which its user reads.
 */
/**
 * The daemon speaks another protocol than this platform: the one fix is to
 * upgrade a side. The address goes to the log; the message can end up in a
 * run's error, so it names the variable, not its value.
 */
function protocolMismatch(env: RemoteRunnerEnv, daemonProtocol: number): Error {
  logger.error("appstrate-runner speaks another protocol", {
    url: env.FIRECRACKER_RUNNER_URL,
    daemonProtocol,
    platformProtocol: RUNNER_PROTOCOL_VERSION,
  });
  return new Error(
    `appstrate-runner (FIRECRACKER_RUNNER_URL): daemon speaks protocol ${daemonProtocol}, ` +
      `platform expects ${RUNNER_PROTOCOL_VERSION} — upgrade the older side`,
  );
}

class RunnerCallError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RunnerCallError";
  }

  /**
   * Whether the daemon may have done what was asked: no answer arrived, or
   * it failed on its side. A 4xx is a definitive refusal — nothing was done.
   */
  get outcomeUnknown(): boolean {
    return this.status === undefined || this.status >= 500;
  }
}

interface RemoteSandboxBackendDeps {
  /**
   * The daemon's fetch — both the control calls and the relay hop. Tests
   * inject a fake daemon; production is the global `fetch`. The init is
   * widened with Bun's `unix` extension: over a UDS runner URL every call
   * dials the socket instead of a TCP host.
   */
  fetchFn?: RelayFetch;
  /** The platform's build identity. Default: `getVersionInfo().app`. */
  appVersion?: string;
}

export class RemoteFirecrackerSandboxBackend implements SandboxBackend {
  private readonly fetchFn: RelayFetch;
  private readonly appVersion: string | undefined;
  /**
   * Sandboxes this process started and has not stopped — the only ids the
   * forwarder serves — each with the controller whose abort cuts the
   * streams the forwarder holds open to it.
   */
  private readonly live = new Map<string, AbortController>();
  private forwarder: ControlForwarder | undefined;

  constructor(deps: RemoteSandboxBackendDeps = {}) {
    this.fetchFn = deps.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.appVersion = deps.appVersion;
  }

  /**
   * Lazy env access — deliberately NOT read at construction: the module
   * registers this backend unconditionally, but only a deployment that
   * selects `SANDBOX_ADAPTER=firecracker` (and thus calls initialize())
   * must provide the variables.
   */
  private requireEnv(): RemoteRunnerEnv {
    try {
      return getRemoteEnv();
    } catch (err) {
      throw new Error(
        `firecracker sandbox backend is not configured: set FIRECRACKER_RUNNER_URL ` +
          `(http(s) address of the appstrate-runner daemon, or unix:///path.sock ` +
          `for a co-located daemon over a Unix socket) and FIRECRACKER_RUNNER_TOKEN ` +
          `(shared bearer secret, at least 16 chars). See ` +
          `apps/api/src/modules/firecracker/README.md. (${getErrorMessage(err)})`,
        { cause: err },
      );
    }
  }

  /**
   * One HTTP call to the daemon. A network failure is logged with the
   * daemon URL (the operator's first question is "which daemon?") and
   * thrown without it; a non-2xx response surfaces the daemon's `{ error }`
   * message, which names no host path. Neither carries a header value.
   */
  private async call(
    route: string,
    opts: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number } = {},
  ): Promise<Response> {
    const env = this.requireEnv();
    const { method = "POST", body, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;
    const origin = env.transport.kind === "unix" ? UNIX_ORIGIN : env.FIRECRACKER_RUNNER_URL;
    let res: Response;
    try {
      res = await this.fetchFn(`${origin}${route}`, {
        method,
        headers: {
          authorization: `Bearer ${env.FIRECRACKER_RUNNER_TOKEN}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        ...(env.transport.kind === "unix" ? { unix: env.transport.socketPath } : {}),
      });
    } catch (err) {
      logger.warn("appstrate-runner request failed", {
        route,
        url: env.FIRECRACKER_RUNNER_URL,
        error: getErrorMessage(err),
      });
      throw new RunnerCallError(
        `appstrate-runner ${route}: the runner daemon did not answer — is appstrate-runner ` +
          `running and reachable at FIRECRACKER_RUNNER_URL? The platform log names the address.`,
        undefined,
        { cause: err },
      );
    }
    if (!res.ok) {
      const error = new RunnerCallError(
        `appstrate-runner ${route}: ${await readErrorMessage(res)}`,
        res.status,
      );
      // A route this protocol has answered as unknown or malformed: the
      // daemon may have been replaced under a running platform. Its version
      // is read again, and a different one is the error to report.
      if ((res.status === 400 || res.status === 404) && route !== RUNNER_ROUTES.health) {
        await this.assertDaemonProtocol();
      }
      throw error;
    }
    return res;
  }

  /** Throws the handshake's mismatch error when the daemon speaks another protocol. */
  private async assertDaemonProtocol(): Promise<void> {
    const res = await this.call(RUNNER_ROUTES.health, { method: "GET" }).catch(() => undefined);
    const body: unknown = await res?.json().catch(() => undefined);
    const protocol = healthResponseSchema.pick({ protocol: true }).safeParse(body);
    if (protocol.success && protocol.data.protocol !== RUNNER_PROTOCOL_VERSION) {
      throw protocolMismatch(this.requireEnv(), protocol.data.protocol);
    }
  }

  /**
   * GET /v1/health and validate the payload. The protocol is read first: a
   * daemon on another protocol answers another health shape, and that
   * mismatch is the error to report.
   */
  private async fetchHealth() {
    const env = this.requireEnv();
    const res = await this.call(RUNNER_ROUTES.health, { method: "GET" });
    const body: unknown = await res.json().catch(() => undefined);
    const protocol = healthResponseSchema.pick({ protocol: true }).safeParse(body);
    if (protocol.success && protocol.data.protocol !== RUNNER_PROTOCOL_VERSION) {
      throw protocolMismatch(env, protocol.data.protocol);
    }
    const parsed = healthResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new Error(
        `appstrate-runner at ${env.FIRECRACKER_RUNNER_URL} returned an unexpected health ` +
          `payload — is this URL really an appstrate-runner daemon?`,
      );
    }
    return parsed.data;
  }

  /**
   * Handshake with the daemon, then bind the control forwarder. This is
   * where a misconfigured deployment fails — missing env vars, unreachable
   * daemon, protocol drift, guest artifacts from another release — with
   * actionable messages, before the first sandbox is started.
   */
  async initialize(): Promise<void> {
    const env = this.requireEnv();
    const health = await this.fetchHealth();
    if (!health.initialized) {
      throw new Error(
        `appstrate-runner at ${env.FIRECRACKER_RUNNER_URL} is up but its Firecracker ` +
          `engine failed to initialize — check the daemon's logs (KVM, artifacts)`,
      );
    }
    // The guest rootfs carries the sidecar: its release is the platform's,
    // under the image rule (only two release versions are comparable).
    const appVersion = this.appVersion ?? getVersionInfo().app;
    const platformRelease = releaseVersion(appVersion);
    const artifactsRelease = releaseVersion(health.artifactsVersion ?? undefined);
    if (platformRelease && artifactsRelease && platformRelease !== artifactsRelease) {
      throw new Error(
        `appstrate-runner at ${env.FIRECRACKER_RUNNER_URL}: guest artifacts are release ` +
          `${health.artifactsVersion}, platform is ${appVersion} — set ` +
          `FIRECRACKER_ARTIFACTS_VERSION=${appVersion} on the runner host and restart appstrate-runner`,
      );
    }
    if (!this.forwarder) {
      this.forwarder = startControlForwarder({
        daemon: {
          origin: env.transport.kind === "unix" ? UNIX_ORIGIN : env.FIRECRACKER_RUNNER_URL,
          token: env.FIRECRACKER_RUNNER_TOKEN,
          ...(env.transport.kind === "unix" ? { unix: env.transport.socketPath } : {}),
        },
        liveSignal: (id) => this.live.get(id)?.signal ?? null,
        fetchFn: this.fetchFn,
      });
    }
    // Surface the daemon's boot-time guest-path self-verification
    // (net-probe.ts) on the platform side too. `guestPathVerified` null =
    // the daemon could not verify (tooling absent or platform down).
    logger.info("firecracker sandbox backend connected", {
      url: env.FIRECRACKER_RUNNER_URL,
      protocol: health.protocol,
      artifactsVersion: health.artifactsVersion,
      platformReachable: health.platformReachable,
      guestPathVerified: health.guestPathVerified,
    });
  }

  /**
   * Closes the control forwarder. The microVMs are the daemon's: a
   * platform restart does not kill them here — each one ends at its
   * sidecar's lifetime deadline or the daemon's host-side ceiling, and an
   * exited one is reaped by the next orphan pass or the daemon's reaper.
   */
  async shutdown(): Promise<void> {
    const forwarder = this.forwarder;
    this.forwarder = undefined;
    for (const streams of this.live.values()) streams.abort();
    this.live.clear();
    await forwarder?.stop();
  }

  /**
   * Reclaims the sandboxes whose microVM has already exited — provably
   * finished, whoever started them. A running microVM is spared: the
   * runner host may be shared by several platform instances, and one of
   * them may still own it.
   */
  /**
   * The ids of every sandbox the daemon holds, whoever started them —
   * another platform sharing the runner host included — a start still in
   * flight included (its stop waits for the start). Needs no
   * `initialize()`. Rejects when the daemon does not answer or answers
   * anything but a list: an empty list would read as "nothing runs".
   */
  async listSandboxes(): Promise<readonly string[]> {
    const res = await this.call(RUNNER_ROUTES.listSandboxes, { method: "GET" });
    const parsed = listSandboxesResponseSchema.safeParse(await res.json().catch(() => undefined));
    if (!parsed.success) {
      throw new Error(`appstrate-runner GET ${RUNNER_ROUTES.listSandboxes}: unexpected response`);
    }
    return parsed.data.sandboxes;
  }

  async cleanupOrphans(): Promise<SandboxCleanupReport> {
    const res = await this.call(RUNNER_ROUTES.reapSandboxes);
    const parsed = reapResponseSchema.safeParse(await res.json().catch(() => undefined));
    if (!parsed.success) {
      throw new Error(`appstrate-runner ${RUNNER_ROUTES.reapSandboxes}: unexpected response`);
    }
    // The workspace is a directory of the guest: it goes with the microVM.
    return { sandboxes: parsed.data.sandboxes, workspaces: 0 };
  }

  /** No image to pull: the sidecar and the runners are the guest rootfs, installed with the daemon. */
  async ensureImages(_images: readonly string[]): Promise<void> {}

  async startSandbox(spec: SandboxStartSpec): Promise<SandboxHandle> {
    const forwarder = this.forwarder;
    if (!forwarder) {
      throw new Error(
        "firecracker sandbox backend is not initialized — refusing to start a sandbox",
      );
    }
    if (!SANDBOX_ID_RE.test(spec.id)) {
      throw new Error(`Invalid sandbox id: ${spec.id}`);
    }
    if (this.live.has(spec.id)) {
      throw new Error(`a sandbox already exists for ${spec.id}`);
    }
    // Live before the call: a stop racing this start must reach the daemon.
    const streams = new AbortController();
    this.live.set(spec.id, streams);
    try {
      await this.call(RUNNER_ROUTES.startSandbox, { body: spec, timeoutMs: START_TIMEOUT_MS });
    } catch (err) {
      // A definitive refusal (4xx: a duplicate id the daemon already runs,
      // an invalid spec) did nothing, and the sandbox it may name is not
      // ours to stop. An unknown outcome — no answer, or a failure on the
      // daemon's side — may have left a booted sandbox, so it is stopped by
      // id before the error propagates (the daemon's stop waits for a start
      // still in flight).
      const unknown = !(err instanceof RunnerCallError) || err.outcomeUnknown;
      logger.warn("Firecracker sandbox start failed", {
        sandboxId: spec.id,
        removing: unknown,
        error: getErrorMessage(err),
      });
      this.dropLive(spec.id, streams);
      if (unknown) await this.stopAfterStart(spec.id);
      throw err;
    }
    // A stop issued while the start was in flight may have reached the
    // daemon first and found nothing to stop; the start then ran the
    // sandbox. Stop it now, and hand no control URL out.
    if (this.live.get(spec.id) !== streams || streams.signal.aborted) {
      this.dropLive(spec.id, streams);
      await this.stopAfterStart(spec.id);
      throw new Error(`firecracker sandbox ${spec.id} was stopped while starting`);
    }
    return { id: spec.id, controlUrl: `${forwarder.base}/sandboxes/${spec.id}` };
  }

  /** Ends this start's own record of `id` — never a later start's. */
  private dropLive(id: string, streams: AbortController): void {
    streams.abort();
    if (this.live.get(id) === streams) this.live.delete(id);
  }

  /** Stops on the daemon a sandbox this start may have left running; a failure is logged. */
  private async stopAfterStart(id: string): Promise<void> {
    await this.call(RUNNER_ROUTES.stopSandbox, { body: { id } }).catch((err) => {
      logger.warn("Firecracker sandbox stop after its start failed", {
        sandboxId: id,
        error: getErrorMessage(err),
      });
    });
  }

  /**
   * Stops a sandbox by id on the daemon, whoever started it: needs no
   * `initialize()` and no record in this process, so the platform's orphan
   * pass stops the sandbox of a run a previous process started. Idempotent;
   * an unknown id is a no-op on the daemon.
   */
  async stopSandbox(id: string): Promise<void> {
    this.live.get(id)?.abort();
    this.live.delete(id);
    // An id the daemon's protocol cannot carry was never started anywhere.
    if (!SANDBOX_ID_RE.test(id)) return;
    await this.call(RUNNER_ROUTES.stopSandbox, { body: { id } });
  }
}
