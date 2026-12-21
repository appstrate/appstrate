// SPDX-License-Identifier: Apache-2.0

/**
 * The sandbox of a run whose loop runs in this process: started through the instance's sandbox
 * backend, reached on its control URL with a sidecar token minted for this run, and stopped when
 * the run ends, whatever the ending. The runs it is shared with (`shared-sandbox.ts`) reach it
 * through the same session, attached.
 *
 * The control URL is the only host the token is sent to. The token is never logged, never put in
 * an error message, never persisted, and carries no platform authority: the sidecar authenticates
 * the platform with it, nothing else.
 *
 * Paths a model gives reach the workspace gateway unchanged ({@link gatewayWorkspacePort}): which
 * paths the workspace serves is the gateway's rule, and no host file path is built from them here.
 */

import { z } from "zod";
import type { CallToolResult } from "@appstrate/mcp-transport";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import {
  CALL_JOURNAL_FLUSH_TIMEOUT_MS,
  SIDECAR_AUTH_HEADER,
  SIDECAR_CALLING_RUN_HEADER,
  OBSERVED_TOOLS_MAX_BYTES,
  SIDECAR_LONG_POLL_MAX_MS,
  WORKSPACE_GATEWAY_LIMITS,
  sidecarIntegrationsReportSchema,
  type SidecarIntegrationsReport,
  type SidecarLaunchSpec,
  workspaceGatewayFailureSchema,
  workspaceListResponseSchema,
  workspaceWriteResponseSchema,
} from "@appstrate/core/sidecar-types";
import type { SandboxBackend } from "@appstrate/core/platform-types";
import { providesWorkspace } from "@appstrate/core/integration";
import { getErrorMessage } from "@appstrate/core/errors";
import { getEnv } from "@appstrate/env";
import { recordContainerSpawn } from "@appstrate/core/telemetry";
import { createMcpHttpClient, type AppstrateMcpClient } from "@appstrate/mcp-transport";
import {
  createConcurrencyGate,
  type ConcurrencySlot,
  type WorkspaceEntry,
  type WorkspaceListing,
  type WorkspacePort,
} from "@appstrate/runner-pi";
import type { Bundle } from "@appstrate/afps-runtime/bundle";
import { readAllBounded } from "@appstrate/afps-runtime/resolvers/upload";
import { logger } from "../../lib/logger.ts";
import { bounded } from "../../lib/bounded.ts";
import { exchangeBound, relayAnswer, untilAborted } from "../credential-proxy/mcp-over-proxy.ts";
import type { AppstrateRunPlan } from "../run-launcher/types.ts";

/** The sidecar refused the token this run minted for it: the sandbox is not this run's. */
export class SidecarTokenRejectedError extends Error {
  constructor(sandboxId: string) {
    super(`The sandbox of run ${sandboxId} refused the platform's sidecar token`);
    this.name = "SidecarTokenRejectedError";
  }
}

/** The sandbox did not answer its health check within the connect deadline. */
export class SandboxNotReadyError extends Error {
  constructor(sandboxId: string, deadlineMs: number, cause?: unknown) {
    super(
      `The sandbox of run ${sandboxId} was not ready within ${deadlineMs} ms` +
        (cause === undefined ? "" : `: ${getErrorMessage(cause)}`),
    );
    this.name = "SandboxNotReadyError";
  }
}

/** The sandbox stopped answering during the run; nothing restarts it. */
export class SandboxStoppedError extends Error {
  constructor(sandboxId: string, cause?: unknown) {
    super(
      `The sandbox of run ${sandboxId} stopped answering` +
        (cause === undefined ? "" : `: ${getErrorMessage(cause)}`),
    );
    this.name = "SandboxStoppedError";
  }
}

/**
 * The sandbox answered a redirect. A sidecar never redirects; a guest that does is trying to send
 * the platform, with the sidecar token, to another address.
 */
export class SandboxRedirectError extends Error {
  constructor(sandboxId: string, status: number) {
    super(
      `The sandbox of run ${sandboxId} answered a redirect (${status}), which a sidecar never does`,
    );
    this.name = "SandboxRedirectError";
  }
}

/**
 * `fetch` to a sandbox's sidecar, which never follows a redirect: a `3xx` is the sandbox's
 * failure ({@link SandboxRedirectError}), its body unread. The error a failed `fetch` throws names
 * the host at most, never a header, so the sidecar token is in no message nor cause.
 */
export async function fetchSidecar(
  sandboxId: string,
  url: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  const res = await fetch(url, { ...init, redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new SandboxRedirectError(sandboxId, res.status);
  }
  return res;
}

/*
 * The most bytes the platform reads of each JSON answer of a sidecar. Every run's loop shares this
 * process, so no answer is read whole past its own bound, each sized to what it legitimately holds.
 */

/**
 * A workspace listing: `listMaxEntries` entries whose paths reach `pathMaxBytes`, about 11 MiB as
 * JSON at most.
 */
export const SIDECAR_LISTING_MAX_BYTES = 16 * 1024 * 1024;

/**
 * A failure answer: an error code of at most 64 characters and a message of at most 4 096, each
 * character escaped to 6 bytes at worst.
 */
const SIDECAR_FAILURE_MAX_BYTES = 32 * 1024;

/** A write's answer: the size written, one safe integer. */
const SIDECAR_WRITE_ANSWER_MAX_BYTES = 1024;

/**
 * An integrations report, per local spec: its tool descriptors within the bound the sidecar holds a
 * server's listing to (`OBSERVED_TOOLS_MAX_BYTES`), and a margin for their fingerprints, the
 * unavailable tools (at most `OBSERVED_TOOLS_MAX_COUNT`) and the error.
 */
function integrationsReportMaxBytes(specCount: number): number {
  return Math.max(1, specCount) * (OBSERVED_TOOLS_MAX_BYTES + 256 * 1024);
}

/**
 * A connect run's result: a login's credential bundle (its secrets, the session it minted and the
 * identity outputs), sealed with AES-256-GCM and base64-encoded.
 */
export const SIDECAR_CONNECT_RESULT_MAX_BYTES = 1024 * 1024;

/**
 * A sidecar's answer the platform does not take: over its bound, not JSON, or outside the
 * sidecar's contract. The sandbox's failure for that request; it does not by
 * itself lose the sandbox.
 */
export class SandboxAnswerError extends Error {
  constructor(sandboxId: string, what: string, why: string) {
    super(`The sandbox of run ${sandboxId} answered ${what} ${why}`);
    this.name = "SandboxAnswerError";
  }
}

/** The JSON body of a sidecar's answer `res`, read within `maxBytes` and checked by `schema`. */
export async function readSidecarAnswer<T>(
  sandboxId: string,
  res: Response,
  schema: z.ZodType<T>,
  what: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<T> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new SandboxAnswerError(sandboxId, what, `over ${maxBytes} bytes`);
  }
  let bytes: Uint8Array;
  try {
    bytes = await readAllBounded(
      res.body ?? new Response(new Uint8Array()).body!,
      maxBytes,
      signal,
    );
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    throw new SandboxAnswerError(
      sandboxId,
      what,
      `that could not be read: ${getErrorMessage(err)}`,
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new SandboxAnswerError(sandboxId, what, "that is not JSON");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new SandboxAnswerError(sandboxId, what, "outside the sidecar's contract");
  }
  return parsed.data;
}

/**
 * The failure answer of `GET /integrations` (`invalid_query`, `boot_failed`): its code and
 * message, each bounded. The workspace gateway's failures have their own contract
 * (`workspaceGatewayFailureSchema`).
 */
const integrationsFailureSchema = z.object({
  error: z.string().max(64).optional(),
  message: z.string().max(4096).optional(),
});

/** Where a sandbox serves a spec's tools: its runner's namespace, and its connection's label there. */
export interface SandboxRunner {
  namespace: string;
  connectionLabel: string | null;
}

/** A run of the tree reaching a sandbox another run started. */
export interface SandboxAttachment {
  /** Its signed run token: the sidecar journals its tool calls with it. */
  runToken: string;
  /** Bounds one of its tool calls, as the run's own limit does. */
  callTimeoutMs: number;
  signal: AbortSignal;
}

/** A sandbox, as a run's loop reaches it: the run that started it, or one it is shared with. */
export interface SandboxSession {
  readonly controlUrl: string;
  /** The workspace over the gateway; `null` for a sandbox started without one. */
  readonly workspace: GatewayWorkspacePort | null;
  /**
   * One tool call over the sidecar's MCP surface, opened once and kept for the run. An answer
   * over the bound a remote server's is read under (`exchangeBound`) fails it at once, said as the sandbox's failure, and the next call opens a
   * new MCP surface.
   */
  callTool(
    params: { name: string; arguments: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<CallToolResult>;
  /**
   * `GET /integrations`, waiting up to `waitMs` for a spec still starting. `signal` ends the
   * request and the reading of its answer, in place of the run's.
   */
  integrations(waitMs?: number, signal?: AbortSignal): Promise<SidecarIntegrationsReport>;
  /** Settles with the error that ended the sandbox, when its health check stops answering. */
  readonly lost: Promise<SandboxStoppedError>;
  /** The error that ended the sandbox, once it was lost. */
  lostError(): SandboxStoppedError | null;
  /**
   * Asks the sidecar to send the calls it journaled to the platform, which takes them only while
   * the run is `running`. Bounded; never rejects; does nothing for a lost sandbox. It may be
   * called any number of times: a drain sends what is queued, so a second one sends nothing new.
   */
  flushCalls(): Promise<void>;
  /** Where the runner of `spec` is served, found by integration and connection. */
  runnerOf(spec: IntegrationSpawnSpec): SandboxRunner;
  /**
   * The same sandbox as another run of the tree reaches it: its workspace and its loss are the
   * same, its tool calls go over an MCP surface of their own that names their run.
   */
  attach(run: SandboxAttachment): SandboxSession;
  /**
   * Ends the session after one last `flushCalls`: the sandbox is stopped, unless the session is an
   * attached one, whose own calls only are ended. Idempotent and bounded; never rejects.
   */
  stop(): Promise<void>;
}

export interface OpenSandboxSessionInput {
  runId: string;
  plan: Pick<AppstrateRunPlan, "bundle" | "runToken" | "timeout" | "resources" | "llmConfig">;
  /**
   * The run's local specs, under the namespaces the platform allocated (`mcpNamespaceSlot`): the
   * sidecar takes them as given (`namespaces: "given"`).
   */
  specs: readonly IntegrationSpawnSpec[];
  /** The run's own: aborted, a sandbox still starting is stopped once its start returns. */
  signal: AbortSignal;
  backend: SandboxBackend;
  /** Bounds the wait for the sidecar's health check once the backend started it. */
  connectDeadlineMs: number;
  /** Grace the platform adds to `plan.timeout` before its safety net aborts the loop. */
  bootGraceMs: number;
  /** How the started sandbox is checked alive; {@link HEALTH_WATCH} for what is not given. */
  health?: Partial<SandboxHealthWatch>;
  /**
   * How long a workspace request the gateway answers `workspace_busy` is sent again;
   * {@link WORKSPACE_BUSY_RETRY_MS} when not given.
   */
  workspaceBusyRetryMs?: number;
}

/**
 * How a started sandbox is checked alive. It is declared lost on evidence that it is gone: a
 * check refused at connection level (refused, reset, no such host) or answered with anything but
 * `200`, seen twice in a row, the second check `recheckMs` after the first; or, for checks that
 * only time out, no answer at all for `silenceLimitMs`. A sidecar slow to answer is not lost.
 */
export interface SandboxHealthWatch {
  intervalMs: number;
  /** Bound on one check; a check past it is silence, never evidence. */
  probeTimeoutMs: number;
  /** Delay of the check that confirms evidence; never past `intervalMs`. */
  recheckMs: number;
  silenceLimitMs: number;
}

/**
 * Margin past the run's own bound of the sandbox's lifetime ceiling (`maxLifetimeSeconds`): a
 * sandbox the platform lost is ended by its sidecar's own deadline (and a backend's, where it
 * enforces one), and on any backend by the sandbox reconciler once its run is terminal
 * (`services/orchestrator/sandbox-reconciler.ts`).
 */
const SANDBOX_LIFETIME_MARGIN_SECONDS = 600;
/** Bound on one stop of a sandbox; past it the stop goes on in the background. */
const SANDBOX_STOP_TIMEOUT_MS = 15_000;
/**
 * A killed sidecar is seen within an interval and a recheck (about 6 s), sooner when a call
 * fails at connection level and checks at once. A silent one is given 60 s: its `/health` is a
 * handler with no I/O, so a minute without any answer is a frozen or partitioned machine, not a
 * loaded one, and a minute is the order of the platform's own stall threshold for a silent run.
 */
const HEALTH_WATCH: SandboxHealthWatch = {
  intervalMs: 5_000,
  probeTimeoutMs: 3_000,
  recheckMs: 1_000,
  silenceLimitMs: 60_000,
};
/** Bound on one health check while the sandbox starts. */
const HEALTH_PROBE_TIMEOUT_MS = 3_000;
/** The largest delay a timer holds; past it a timer fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The bound of a run's tool call in a sandbox: the run's own limit (its timeout and the platform's
 * grace) or a cancel ends it, never something sooner: a silent `bash` call may run for as long as
 * the run may.
 */
export function sandboxCallTimeoutMs(timeoutSeconds: number, bootGraceMs: number): number {
  return Math.min(timeoutSeconds * 1000 + bootGraceMs, MAX_TIMER_MS);
}

/** The manifest of `packageId` in the run's bundle. */
export function bundleManifestOf(bundle: Bundle, packageId: string): unknown {
  for (const pkg of bundle.packages.values()) {
    if ((pkg.manifest as { name?: unknown }).name === packageId) return pkg.manifest;
  }
  return undefined;
}

/** Whether one of `specs` gives the run its workspace (`providesWorkspace`). */
export function specsProvideWorkspace(
  bundle: Bundle,
  specs: readonly IntegrationSpawnSpec[],
): boolean {
  return specs.some((spec) => providesWorkspace(bundleManifestOf(bundle, spec.integrationId)));
}

/**
 * The run size the sandbox of `specs` is started with: the run's, when one of them is sized
 * (`runnerGrants`), else none.
 */
export function sandboxResources(
  plan: Pick<AppstrateRunPlan, "resources">,
  specs: readonly IntegrationSpawnSpec[],
): AppstrateRunPlan["resources"]["workload"] | null {
  return specs.some((spec) => spec.sized === true) ? plan.resources.workload : null;
}

/** A sidecar's token for one run or connect login: 32 random bytes, base64url. */
export function mintSidecarAuthToken(): string {
  return crypto.getRandomValues(new Uint8Array(32)).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
}

/** What the sandbox's sidecar is started with: the run's local specs and nothing of the model. */
function sidecarLaunchSpec(
  input: OpenSandboxSessionInput,
  sidecarAuthToken: string,
): SidecarLaunchSpec {
  const { plan } = input;
  // The instance's egress route, never the run's to choose.
  const proxyUrl = getEnv().PROXY_URL;
  return {
    runToken: plan.runToken,
    sidecarAuthToken,
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(plan.llmConfig.contextWindow != null
      ? { modelContextWindow: plan.llmConfig.contextWindow }
      : {}),
    ...(plan.llmConfig.maxTokens != null ? { modelMaxTokens: plan.llmConfig.maxTokens } : {}),
    // What the platform applies itself stays with it: a spec's `api_call` (`api-source.ts`), the
    // tools its manifest declares, and which of its server's tools the run exposes
    // (`exposeReportedTools`), each run sharing the sandbox having its own selection.
    integrations: input.specs.map(
      ({
        apiCalls: _served,
        declaredTools: _declared,
        toolAllowlist: _selected,
        hiddenTools: _hidden,
        blockedTools: _blocked,
        approvedToolFingerprints: _approved,
        ...spec
      }) => spec,
    ),
    namespaces: "given",
  };
}

/** Stops `id` on `backend`, bounded; logs a failure instead of throwing. */
export async function stopSandboxBounded(backend: SandboxBackend, id: string): Promise<void> {
  const stop = backend.stopSandbox(id).catch((err: unknown) => {
    logger.warn("Could not stop a run's sandbox", { runId: id, error: getErrorMessage(err) });
  });
  if ((await bounded(stop, SANDBOX_STOP_TIMEOUT_MS)) === "timeout") {
    logger.warn("A run's sandbox did not stop in time; its stop goes on", {
      runId: id,
      timeoutMs: SANDBOX_STOP_TIMEOUT_MS,
    });
  }
}

/**
 * Starts the run's sandbox and waits for its sidecar to answer. A start that fails half-way, an
 * abort during the start and a sidecar that never answers all stop the sandbox before rejecting.
 * The time it takes is the run's spawn time, recorded on failure too: `boundary` when the backend
 * did not start the sandbox, `workload` when its sidecar never answered.
 */
export async function openSandboxSession(input: OpenSandboxSessionInput): Promise<SandboxSession> {
  const { runId, backend } = input;
  input.signal.throwIfAborted();
  const spawnStart = Date.now();
  const token = mintSidecarAuthToken();
  const workspace = specsProvideWorkspace(input.plan.bundle, input.specs);
  let controlUrl: string;
  try {
    const handle = await backend.startSandbox({
      id: runId,
      sidecar: sidecarLaunchSpec(input, token),
      workspace,
      resources: sandboxResources(input.plan, input.specs),
      // Whole seconds: a manifest may declare a fractional timeout, and both backends take an integer.
      maxLifetimeSeconds:
        Math.ceil(input.plan.timeout) +
        Math.ceil(input.bootGraceMs / 1000) +
        SANDBOX_LIFETIME_MARGIN_SECONDS,
    });
    controlUrl = handle.controlUrl.replace(/\/+$/, "");
  } catch (err) {
    recordContainerSpawn(Date.now() - spawnStart, { errorType: "boundary" });
    await stopSandboxBounded(backend, runId);
    throw err;
  }
  try {
    input.signal.throwIfAborted();
    await waitForHealth(runId, controlUrl, input.connectDeadlineMs, input.signal);
    input.signal.throwIfAborted();
  } catch (err) {
    recordContainerSpawn(Date.now() - spawnStart, { errorType: "workload" });
    await stopSandboxBounded(backend, runId);
    throw err;
  }
  recordContainerSpawn(Date.now() - spawnStart);
  return sandboxSession({
    runId,
    controlUrl,
    token,
    workspace,
    specs: input.specs,
    integrationsReportMaxBytes: integrationsReportMaxBytes(input.specs.length),
    backend,
    signal: input.signal,
    health: { ...HEALTH_WATCH, ...input.health },
    workspaceBusyRetryMs: input.workspaceBusyRetryMs ?? WORKSPACE_BUSY_RETRY_MS,
    callTimeoutMs: sandboxCallTimeoutMs(input.plan.timeout, input.bootGraceMs),
  });
}

/** Polls `/health` until it answers `200`, within `deadlineMs`. */
async function waitForHealth(
  runId: string,
  controlUrl: string,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  let last: unknown;
  for (let delay = 50; Date.now() < deadline; delay = Math.min(delay * 2, 1_000)) {
    signal.throwIfAborted();
    try {
      const res = await fetchSidecar(runId, `${controlUrl}/health`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS)]),
      });
      await res.body?.cancel();
      if (res.ok) return;
      last = new Error(`health answered ${res.status}`);
    } catch (err) {
      signal.throwIfAborted();
      if (err instanceof SandboxRedirectError) throw err;
      last = err;
    }
    await Bun.sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
  }
  throw new SandboxNotReadyError(runId, deadlineMs, last);
}

function sandboxSession(o: {
  runId: string;
  controlUrl: string;
  token: string;
  workspace: boolean;
  specs: readonly IntegrationSpawnSpec[];
  /** The bound of its integrations report ({@link integrationsReportMaxBytes}). */
  integrationsReportMaxBytes: number;
  backend: SandboxBackend;
  signal: AbortSignal;
  health: SandboxHealthWatch;
  workspaceBusyRetryMs: number;
  callTimeoutMs: number;
}): SandboxSession {
  const { runId, controlUrl, health } = o;
  const auth = { [SIDECAR_AUTH_HEADER]: o.token };
  /** Aborted by `stop()`: ends every request of the session. */
  const closed = new AbortController();

  const { promise: lost, resolve: markLost } = Promise.withResolvers<SandboxStoppedError>();
  let lostError: SandboxStoppedError | null = null;
  const lose = (cause: unknown) => {
    if (lostError || closed.signal.aborted) return;
    lostError = new SandboxStoppedError(runId, cause);
    logger.warn("A run's sandbox stopped answering", { runId, error: getErrorMessage(cause) });
    markLost(lostError);
  };

  /** When the sidecar last answered a check or a request with success. */
  let answeredAt = Date.now();
  /** Consecutive checks that saw evidence of a sidecar gone. */
  let evidence = 0;
  let checking = false;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  /** One health check, judged as {@link SandboxHealthWatch} says. */
  const check = async () => {
    if (checking || lostError || closed.signal.aborted) return;
    checking = true;
    let failure: unknown = null;
    let silent = false;
    try {
      const res = await fetchSidecar(runId, `${controlUrl}/health`, {
        signal: AbortSignal.any([closed.signal, AbortSignal.timeout(health.probeTimeoutMs)]),
      });
      await res.body?.cancel();
      if (!res.ok) failure = new Error(`health answered ${res.status}`);
    } catch (err) {
      failure = err;
      silent = err instanceof Error && err.name === "TimeoutError";
    } finally {
      checking = false;
    }
    if (closed.signal.aborted) return;
    if (failure === null) {
      answeredAt = Date.now();
      evidence = 0;
      return;
    }
    if (failure instanceof SandboxRedirectError) return lose(failure);
    if (silent) {
      evidence = 0;
      const silence = Date.now() - answeredAt;
      if (silence >= health.silenceLimitMs) {
        lose(new Error(`no answer for ${Math.round(silence / 1000)} s`));
      }
      return;
    }
    if (++evidence >= 2) return lose(failure);
    clearTimeout(recheck);
    recheck = setTimeout(() => void check(), Math.min(health.recheckMs, health.intervalMs));
    recheck.unref?.();
  };
  const watch = setInterval(() => void check(), health.intervalMs);
  watch.unref?.();

  /**
   * A request that failed without its own abort: a redirect loses the sandbox; a failure at
   * connection level checks its health at once, so a sidecar that died is reported without
   * waiting for the next check.
   */
  const failed = (err: unknown, signal: AbortSignal | null | undefined): unknown => {
    if (err instanceof SandboxRedirectError) {
      lose(err);
      return lostError ?? err;
    }
    if (!signal?.aborted) void check();
    return err;
  };

  /** One request to the sidecar; a refused token is its own error, the token is never echoed. */
  const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
    if (lostError) throw lostError;
    const signal = AbortSignal.any([closed.signal, ...(init.signal ? [init.signal] : [])]);
    let res: Response;
    try {
      res = await fetchSidecar(runId, `${controlUrl}${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), ...auth },
        signal,
      });
    } catch (err) {
      throw failed(err, signal);
    }
    // The sidecar's deny-by-default middleware answers 401 to a token it does not hold.
    if (res.status === 401) {
      await res.body?.cancel();
      throw new SidecarTokenRejectedError(runId);
    }
    if (res.ok) answeredAt = Date.now();
    return res;
  };

  /**
   * An MCP surface, opened by its first call: `headers` name who calls beside the sidecar token,
   * `callTimeoutMs` bounds each call, `closing` ends every exchange.
   */
  const mcpSurface = (
    headers: Record<string, string>,
    callTimeoutMs: number,
    closing: AbortSignal,
  ) => {
    /** The client, and the failure of an exchange of it that read past its bound. */
    let client: Promise<{ client: AppstrateMcpClient; exceeded: AbortController }> | undefined;
    const open = async () => {
      if (lostError) throw lostError;
      const exceeded = new AbortController();
      const bound = exchangeBound();
      const opened = await createMcpHttpClient(`${controlUrl}/mcp`, {
        clientInfo: { name: "appstrate-run-loop", version: "1.0" },
        extraHeaders: { ...auth, ...headers },
        // A cancelled call closes its stream, and the sidecar cancels its runner's call.
        era: "modern",
        signal: closing,
        // Replaces the SDK's 60 s request timeout, which would cut a silent call.
        defaultTimeoutMs: callTimeoutMs,
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          let res: Response;
          try {
            // Bun's socket idle timeout (5 min by default) would cut a silent call too; the
            // request's signal and the call's timeout above bound it instead.
            res = await fetchSidecar(runId, url, { ...init, timeout: false } as RequestInit);
          } catch (err) {
            throw failed(err, init?.signal);
          }
          if (res.status === 401) {
            await res.body?.cancel();
            throw new SidecarTokenRejectedError(runId);
          }
          if (res.ok) answeredAt = Date.now();
          // Bounded as a remote server's answer is: past it, the exchange fails at once.
          const relayed = relayAnswer(res.body, {
            request: init?.body,
            headers: res.headers,
            bound,
            readFailure: (err) => (err instanceof Error ? err : new Error(getErrorMessage(err))),
            fail: (err) => {
              if (exceeded.signal.aborted) return;
              exceeded.abort(new SandboxAnswerError(runId, "an MCP exchange", err.message));
              // The surface is dropped: the next call opens a new one.
              const dropped = client;
              client = undefined;
              void dropped?.then((c) => c.client.close()).catch(() => {});
            },
          });
          return new Response(relayed, { status: res.status, headers: res.headers });
        }) as typeof fetch,
      });
      return { client: opened, exceeded };
    };
    return {
      async callTool(
        params: { name: string; arguments: Record<string, unknown> },
        signal: AbortSignal,
      ): Promise<CallToolResult> {
        const { client: opened, exceeded } = await (client ??= open().catch((err: unknown) => {
          client = undefined;
          throw err;
        }));
        try {
          return (await untilAborted(
            opened.callTool(params, { signal }),
            exceeded.signal,
          )) as CallToolResult;
        } catch (err) {
          throw exceeded.signal.aborted ? exceeded.signal.reason : err;
        }
      },
      /** Closes the client, when one was opened. Bounded; never rejects. */
      async close(): Promise<void> {
        const opened = client;
        if (!opened) return;
        await bounded(
          opened.then((c) => c.client.close()),
          2_000,
        ).catch(() => {});
      },
    };
  };

  let stopped: Promise<void> | undefined;

  // The calls the sidecar journaled reach the platform before it goes, when it still answers.
  // A lost sandbox is not asked: the calls it journaled since its last flush are not recorded
  // in the run's connection-call journal; the run's log and its error say the sandbox stopped
  // answering ("The sandbox of run … stopped answering").
  const flushCalls = async (): Promise<void> => {
    if (lostError) return;
    await bounded(
      request("/calls/flush", {
        method: "POST",
        signal: AbortSignal.timeout(CALL_JOURNAL_FLUSH_TIMEOUT_MS),
      }).then((res) => res.body?.cancel()),
      // Outlasts the sidecar's own drain deadline, so the caller never cuts a drain short.
      CALL_JOURNAL_FLUSH_TIMEOUT_MS,
    ).catch(() => {});
  };

  const integrations = async (
    waitMs: number,
    signal: AbortSignal,
  ): Promise<SidecarIntegrationsReport> => {
    const wait = Math.max(0, Math.min(Math.trunc(waitMs), SIDECAR_LONG_POLL_MAX_MS));
    const res = await request(`/integrations?wait_ms=${wait}`, { signal });
    if (!res.ok) {
      const failure = await readSidecarAnswer(
        runId,
        res,
        integrationsFailureSchema,
        "its integrations' failure",
        SIDECAR_FAILURE_MAX_BYTES,
        signal,
      ).catch(() => null);
      throw new Error(
        `The sandbox's integrations did not start: ${failure?.message ?? `status ${res.status}`}`,
      );
    }
    return readSidecarAnswer(
      runId,
      res,
      sidecarIntegrationsReportSchema,
      "its integrations' report",
      o.integrationsReportMaxBytes,
      signal,
    );
  };
  const runnerOf = (spec: IntegrationSpawnSpec): SandboxRunner => {
    const runner = o.specs.find(
      (s) => s.integrationId === spec.integrationId && s.connection?.id === spec.connection?.id,
    );
    if (!runner) {
      throw new Error(`The sandbox of run ${runId} does not run '${spec.integrationId}'`);
    }
    return { namespace: runner.namespace, connectionLabel: runner.connection?.label ?? null };
  };
  // One port, whichever run goes through it: its slots are the gateway's own.
  const workspace = o.workspace
    ? gatewayWorkspacePort(runId, request, o.workspaceBusyRetryMs)
    : null;
  const own = mcpSurface({}, o.callTimeoutMs, closed.signal);

  const session: SandboxSession = {
    controlUrl,
    workspace,
    callTool: own.callTool,
    integrations: (waitMs = 0, signal = o.signal) => integrations(waitMs, signal),
    lost,
    lostError: () => lostError,
    flushCalls,
    runnerOf,
    attach(run) {
      const detached = new AbortController();
      const surface = mcpSurface(
        { [SIDECAR_CALLING_RUN_HEADER]: run.runToken },
        run.callTimeoutMs,
        AbortSignal.any([closed.signal, detached.signal]),
      );
      let left: Promise<void> | undefined;
      return {
        ...session,
        callTool: surface.callTool,
        integrations: (waitMs = 0, signal = run.signal) => integrations(waitMs, signal),
        stop: () =>
          (left ??= (async () => {
            await flushCalls();
            detached.abort();
            await surface.close();
          })()),
      };
    },
    stop: () =>
      (stopped ??= (async () => {
        clearInterval(watch);
        clearTimeout(recheck);
        await flushCalls();
        closed.abort();
        await own.close();
        await stopSandboxBounded(o.backend, runId);
      })()),
  };
  return session;
}

type SidecarRequest = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * What a gateway code tells the model, for the codes it can act on or that name what the path is.
 * The gateway sends these codes without words of its own.
 */
const GATEWAY_FAILURE_HINTS: Record<string, string> = {
  workspace_full: "the workspace has no space left: delete files it no longer needs, or write less",
  too_large: `a file moves through the workspace gateway up to ${WORKSPACE_GATEWAY_LIMITS.fileMaxBytes} bytes`,
  not_a_directory:
    "it is a symlink, a FIFO, a socket or a device: the workspace gateway lists and reads regular files and directories only",
  refused:
    "the path is, or goes through, a symlink, a hard-linked file or a directory the sidecar may not read: the workspace gateway does not follow or open them",
  backend_error: "the sandbox's workspace could not be reached",
};

/** What the gateway says of a failed request: its error code (or the status), and its words. */
async function readGatewayFailure(
  runId: string,
  res: Response,
  op: string,
): Promise<{ code: string; said: string | undefined }> {
  const body = await readSidecarAnswer(
    runId,
    res,
    workspaceGatewayFailureSchema,
    `a ${op} failure`,
    SIDECAR_FAILURE_MAX_BYTES,
  ).catch(() => null);
  const code = body?.error ?? `status ${res.status}`;
  return { code, said: body?.message ?? GATEWAY_FAILURE_HINTS[code] };
}

/** The error of a failed workspace request, naming its path and the gateway's code. */
function gatewayError(op: string, path: string, failure: { code: string; said?: string }): Error {
  return new Error(
    `workspace ${op} of ${JSON.stringify(path)} failed: ${failure.code}${failure.said ? ` (${failure.said})` : ""}`,
  );
}

async function gatewayFailure(
  runId: string,
  res: Response,
  op: string,
  path: string,
): Promise<Error> {
  return gatewayError(op, path, await readGatewayFailure(runId, res, op));
}

/**
 * The codes a listing answers for a path that names nothing: no such entry (`not_found`), or a
 * parent that is a file (`conflict`). A path naming a symlink, a FIFO, a socket or a device
 * (`not_a_directory`) names something the gateway does not list: that is an error, not an
 * absence, so the outputs sweep does not report as complete what it could not see, and a stat
 * does not call absent a file the sandbox's own tools open.
 */
const LISTING_ABSENT_CODES: ReadonlySet<string> = new Set(["not_found", "conflict"]);

/**
 * How long a request the gateway answers `workspace_busy` is sent again, at the pace its
 * `Retry-After` asks. The port never holds more transfers or listings than the gateway runs, so the
 * answer only comes in the moment between the end of a request here and the gateway freeing its
 * slot (milliseconds); a gateway still busy after this long is held by something else, and says so.
 */
const WORKSPACE_BUSY_RETRY_MS = 10_000;

/** Waits `ms`, or rejects with `signal`'s reason once it aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** True for the gateway's answer that all its slots of a kind (transfers, listings) are taken. */
async function isWorkspaceBusy(res: Response): Promise<boolean> {
  if (res.status !== 503) return false;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { error?: unknown } | null;
  return body?.error === "workspace_busy";
}

/** `stream`, whose `slot` is released once it ends, fails or is cancelled. */
function releasingSlot(
  stream: ReadableStream<Uint8Array>,
  slot: ConcurrencySlot,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (err) {
        slot.release();
        controller.error(err);
        return;
      }
      if (!chunk.done) return controller.enqueue(chunk.value);
      slot.release();
      controller.close();
    },
    cancel(reason) {
      slot.release();
      return reader.cancel(reason);
    },
  });
}

/** True when a `416` says `range` starts at or past the file's end: it reads as nothing. */
function pastTheEnd(res: Response, range: { start: number } | undefined): boolean {
  const total = /^bytes \*\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1];
  return (
    res.status === 416 && range !== undefined && total !== undefined && range.start >= Number(total)
  );
}

/**
 * The workspace of a sandbox, over its gateway (`GET`/`PUT /workspace/file`,
 * `GET /workspace/list`). The path goes as the caller gave it; the gateway decides.
 *
 * The gateway runs at most `transfersMax` file reads and writes at once, and apart from them at
 * most `listsMax` listings, and answers one more of either `503 workspace_busy`. The port never
 * sends more: a request waits for a slot of its kind (a read holds it until its body ends or is
 * dropped), so the run's file placement, its output sweep and the model's tool calls share the
 * slots instead of racing for them. A busy answer to a request that can be sent again (a listing,
 * a read, a write of bytes held here) is retried for `busyRetryMs`
 * ({@link WORKSPACE_BUSY_RETRY_MS}); a streamed write cannot be.
 */
function gatewayWorkspacePort(
  runId: string,
  request: SidecarRequest,
  busyRetryMs: number,
): GatewayWorkspacePort {
  const query = (path: string) => `?path=${encodeURIComponent(path)}`;
  const transfers = createConcurrencyGate({
    mode: "queue",
    max: () => WORKSPACE_GATEWAY_LIMITS.transfersMax,
  });
  const listings = createConcurrencyGate({
    mode: "queue",
    max: () => WORKSPACE_GATEWAY_LIMITS.listsMax,
  });
  /** `send`'s answer, holding a slot of `gate` the caller releases. */
  const gated = async (
    gate: typeof transfers,
    send: () => Promise<Response>,
    resendable: boolean,
    signal: AbortSignal | undefined,
  ): Promise<{ res: Response; slot: ConcurrencySlot }> => {
    const slot = await gate.acquire(signal);
    try {
      const deadline = Date.now() + busyRetryMs;
      for (;;) {
        const res = await send();
        if (!resendable || Date.now() >= deadline || !(await isWorkspaceBusy(res))) {
          return { res, slot };
        }
        await res.body?.cancel();
        const asked = Number(res.headers.get("retry-after"));
        const wait = Number.isFinite(asked) && asked > 0 ? asked * 1000 : 1000;
        await pause(Math.min(wait, Math.max(0, deadline - Date.now())), signal);
      }
    } catch (err) {
      slot.release();
      throw err;
    }
  };
  return {
    async read(path, o = {}) {
      const headers: Record<string, string> = {};
      if (o.range) headers.range = `bytes=${o.range.start}-${o.range.end ?? ""}`;
      const { res, slot } = await gated(
        transfers,
        () =>
          request(`/workspace/file${query(path)}`, {
            headers,
            ...(o.signal ? { signal: o.signal } : {}),
          }),
        true,
        o.signal,
      );
      const refuse = async (err: Error | Promise<Error>) => {
        slot.release();
        await res.body?.cancel().catch(() => {});
        throw await err;
      };
      // An empty file, or a range from its end on, has no byte to give.
      if (pastTheEnd(res, o.range)) {
        slot.release();
        await res.body?.cancel().catch(() => {});
        return new Response(new Uint8Array()).body!;
      }
      if (!res.ok) return refuse(gatewayFailure(runId, res, "read", path));
      const declared = Number(res.headers.get("content-length"));
      const max = o.maxBytes ?? WORKSPACE_GATEWAY_LIMITS.fileMaxBytes;
      if (Number.isFinite(declared) && declared > max) {
        return refuse(new Error(`${path} is over ${max} bytes`));
      }
      return releasingSlot(
        (res.body ?? new Response(new Uint8Array()).body!).pipeThrough(byteCap(max, path)),
        slot,
      );
    },
    async write(path, body, o = {}) {
      // A stream goes as it is read: the gateway may answer before taking all of it (a full
      // workspace), and the answer ends the upload.
      const { res, slot } = await gated(
        transfers,
        () =>
          request(`/workspace/file${query(path)}`, {
            method: "PUT",
            body,
            ...(body instanceof Uint8Array ? {} : { duplex: "half" }),
            headers: { "content-type": "application/octet-stream" },
            ...(o.signal ? { signal: o.signal } : {}),
          }),
        body instanceof Uint8Array,
        o.signal,
      );
      try {
        if (!res.ok) throw await gatewayFailure(runId, res, "write", path);
        const written = await readSidecarAnswer(
          runId,
          res,
          workspaceWriteResponseSchema,
          `the write of ${JSON.stringify(path)}`,
          SIDECAR_WRITE_ANSWER_MAX_BYTES,
          o.signal,
        );
        return { size: written.size };
      } finally {
        slot.release();
      }
    },
    list: (path, o = {}) => list(path, o.recursive === true, o.signal),
    async stat(path, o = {}) {
      // The listing of a file is its own entry, under the path as the gateway spells it (no
      // empty or `.` segment); of a directory, what it holds.
      const listing = await list(path, false, o.signal, "stat");
      if (listing === null) return null;
      const spelled = path
        .split("/")
        .filter((segment) => segment !== "" && segment !== ".")
        .join("/");
      const [only] = listing.entries;
      if (listing.entries.length === 1 && only!.type === "file" && only!.path === spelled) {
        return only!;
      }
      return { path, type: "dir", size: 0 };
    },
  };

  /**
   * `GET /workspace/list` of `path` through a listing slot, its answer checked
   * (`workspaceListResponseSchema`, core); a path that names nothing ({@link LISTING_ABSENT_CODES})
   * lists as empty, or as `null` for a stat. Any other failure is an error naming the path.
   */
  async function list(
    path: string,
    recursive: boolean,
    signal: AbortSignal | undefined,
  ): Promise<WorkspaceListing>;
  async function list(
    path: string,
    recursive: boolean,
    signal: AbortSignal | undefined,
    op: "stat",
  ): Promise<WorkspaceListing | null>;
  async function list(
    path: string,
    recursive: boolean,
    signal: AbortSignal | undefined,
    op: "list" | "stat" = "list",
  ): Promise<WorkspaceListing | null> {
    const { res, slot } = await gated(
      listings,
      () =>
        request(
          `/workspace/list${query(path)}&recursive=${recursive ? "true" : "false"}`,
          signal ? { signal } : {},
        ),
      true,
      signal,
    );
    try {
      if (!res.ok) {
        const failure = await readGatewayFailure(runId, res, op);
        if (!LISTING_ABSENT_CODES.has(failure.code)) throw gatewayError(op, path, failure);
        return op === "stat" ? null : { entries: [], truncated: false };
      }
      const listing = await readSidecarAnswer(
        runId,
        res,
        workspaceListResponseSchema,
        `the listing of ${JSON.stringify(path)}`,
        SIDECAR_LISTING_MAX_BYTES,
        signal,
      );
      return {
        entries: listing.entries.map((e): WorkspaceEntry => ({ ...e })),
        truncated: listing.truncated === true,
      };
    } finally {
      slot.release();
    }
  }
}

/** Fails the stream once more than `max` bytes went by: a reply is untrusted. */
function byteCap(max: number, path: string): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > max) {
        controller.error(new Error(`${path} is over ${max} bytes`));
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

/** A workspace port over a sidecar's gateway: it answers {@link WorkspacePort.stat} too. */
export type GatewayWorkspacePort = WorkspacePort & Required<Pick<WorkspacePort, "stat">>;

/**
 * The workspace of a sandbox still starting: each operation waits for the session, or for its own
 * `signal`, whichever comes first, then goes through the session's gateway. A sandbox that failed
 * to start fails the operation with its error.
 */
export function deferredWorkspacePort(
  session: () => Promise<SandboxSession>,
): GatewayWorkspacePort {
  const port = async (signal?: AbortSignal): Promise<GatewayWorkspacePort> => {
    const opening = session();
    const opened = await (signal ? untilAborted(opening, signal) : opening);
    if (!opened.workspace) throw new Error("The run's sandbox has no workspace");
    return opened.workspace;
  };
  return {
    read: async (path, o) => (await port(o?.signal)).read(path, o),
    write: async (path, body, o) => (await port(o?.signal)).write(path, body, o),
    list: async (path, o) => (await port(o?.signal)).list(path, o),
    stat: async (path, o) => (await port(o?.signal)).stat(path, o),
  };
}

/** How long a run's release waits for a sandbox still starting before stopping it by id. */
const SANDBOX_START_SETTLE_MS = 15_000;

/**
 * Stops the sandbox `opening` starts, whatever state it is in: a started session is stopped; a
 * start that failed already stopped what it began; a start still running past
 * `settleMs` ({@link SANDBOX_START_SETTLE_MS}) is stopped by id, and stops itself once it returns
 * (its signal is the run's, aborted by then). Never rejects.
 */
export async function releaseSandbox(
  opening: Promise<SandboxSession>,
  backend: SandboxBackend,
  id: string,
  settleMs = SANDBOX_START_SETTLE_MS,
): Promise<void> {
  const settled = await bounded(
    opening.then(
      (session) => session,
      () => null,
    ),
    settleMs,
  );
  if (settled === "timeout") await stopSandboxBounded(backend, id);
  else if (settled) await settled.stop();
}
