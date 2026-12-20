// SPDX-License-Identifier: Apache-2.0

import { createApp, buildSidecarRuntimeDeps, SIDECAR_IDLE_TIMEOUT_SECONDS } from "./app.ts";
import { logger } from "./logger.ts";
import {
  bootIntegrations,
  readConnectSpec,
  readIntegrationSpecsFromEnv,
  runConnectOnce,
} from "./integrations-boot.ts";
import type { AppstrateToolDefinition } from "@appstrate/mcp-transport";
import type { SidecarConnectResult } from "@appstrate/core/sidecar-types";
import { scrubSecretMaterial } from "@appstrate/mcp-transport";
import { parseSidecarEnv } from "./env.ts";
import { createCallReporter } from "./call-reporter.ts";
import { createConnectResultApp, sealConnectBundle } from "./connect-result.ts";
import { IntegrationReadiness } from "./integrations-readiness.ts";
import { workspaceBackendFor } from "./workspace-gateway.ts";
import {
  armLifetimeDeadline,
  CONNECT_RESULT_EXIT_DELAY_MS,
  createBootTeardown,
  createTermination,
  scheduleTimeout,
} from "./lifetime.ts";

function readPositiveIntFromEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number.parseInt(raw, 10);
  // Soft-fail at boot: if the launcher passes a garbage value we fall back
  // to the run-budget-only path rather than refusing to start. The
  // platform always emits stringified positive ints — anything else is a
  // launcher bug we want surfaced via logs, not a hard sidecar crash.
  if (!Number.isFinite(parsed) || parsed <= 0) {
    logger.warn("Sidecar env: ignoring invalid value", { name, raw });
    return undefined;
  }
  return parsed;
}

const connectLoginJson = process.env.CONNECT_LOGIN_JSON;

// A malformed env is a launcher bug: the sidecar refuses to start, and the platform sees a
// sandbox that never answers.
const env = parseSidecarEnv();

// The one way the sidecar stops on its own (SIGTERM, its lifetime, a connect result read): drain
// the call journal, tear down the runners and listeners it started, exit. Run mode fills in the
// steps once it has them; the deadline is armed here, at boot, from the launch value alone.
const stopSteps: { drain?: () => Promise<void>; teardown?: () => Promise<void> } = {};
const terminate = createTermination({
  drain: async () => stopSteps.drain?.(),
  teardown: async () => stopSteps.teardown?.(),
  exit: (code) => process.exit(code),
});
armLifetimeDeadline(env.maxLifetimeSeconds, terminate);

// Config is set once at startup via env vars — sidecars are spawned per-run
// with credentials already baked in.
const config = {
  platformApiUrl: env.platformApiUrl,
  runToken: env.runToken,
  sidecarAuthToken: env.sidecarAuthToken,
  modelContextWindow: readPositiveIntFromEnv("MODEL_CONTEXT_WINDOW"),
  modelMaxTokens: readPositiveIntFromEnv("MODEL_MAX_TOKENS"),
};

// ─── Connect mode (`runAt: "link"` ephemeral connect-run) ───
// When `CONNECT_LOGIN_JSON` is present the sidecar runs the single
// integration's `login` tool exactly once via `runConnectOnce` and serves the
// outcome on `GET /connect/result?wait_ms=` (`{ sealed }` | `{ error }`) behind
// its token, until it is stopped. `/mcp` is never started.
//
// SECURITY: the captured bundle is a plaintext credential (token / cookie /
// API key / custom secret). It is sealed (`sealConnectBundle`) with a
// per-connect-run ephemeral key the launcher generated and handed us via
// `CONNECT_RESULT_KEY` (same trust channel as `CONNECT_LOGIN_JSON`, which
// already carries the login secret); the launcher holds the key and decrypts.
// Error messages are NOT secrets and stay plaintext (scrubbed) so a failure is
// diagnosable.
async function runConnect(resultKey: Buffer): Promise<string> {
  const spec = readConnectSpec(connectLoginJson!);
  const bundle = await runConnectOnce(spec, {
    platformApiUrl: env.platformApiUrl,
    runToken: env.runToken,
    ...(env.runId && { runId: env.runId }),
  });
  return sealConnectBundle(bundle, resultKey);
}

/** The connect-mode surface: `/health` and `/connect/result`. */
function startConnectMode(resultKey: Buffer): ReturnType<typeof createConnectResultApp> {
  const result: Promise<SidecarConnectResult> = runConnect(resultKey).then(
    (sealed) => ({ sealed }),
    (err: unknown) => ({
      error: scrubSecretMaterial(err instanceof Error ? err.message : String(err)),
    }),
  );
  return createConnectResultApp({
    sidecarAuthToken: env.sidecarAuthToken,
    ...(env.runId && { runId: env.runId }),
    result,
    // The launcher normally stops the sidecar by id once it read the result; this exit is for
    // a launcher that cannot.
    onResultRead: () => {
      scheduleTimeout(() => void terminate("connect_result_read"), CONNECT_RESULT_EXIT_DELAY_MS);
    },
  });
}

/** The run-mode surface: the integrations' boot and the control app. */
function startRunMode(): ReturnType<typeof createApp> {
  // Integrations boot IN THE BACKGROUND so the control port answers at once: `GET /integrations`
  // reports each spec as it settles, and `/mcp` lists the tools registered so far. The run's
  // tool-output budget bounds every runner's results; its blob store also goes to `/mcp`
  // (`createApp`), so a resource_link a spilled result became resolves through resources/read.
  const runtimeDeps = buildSidecarRuntimeDeps({
    config,
    ...(env.runId && { runId: env.runId }),
  });

  // The run's call journal: drained by `POST /calls/flush` before the platform finalizes, and on
  // SIGTERM (`docs/architecture/SIDECAR.md`, Call journal).
  const callReporter = createCallReporter({
    platformApiUrl: config.platformApiUrl,
    runToken: config.runToken,
  });
  stopSteps.drain = () => callReporter.drain();
  // In place before the boot starts: a stop mid-boot reaches the runners already started.
  const bootTeardown = createBootTeardown();
  stopSteps.teardown = bootTeardown.teardown;
  process.once("SIGTERM", () => void terminate("sigterm"));

  let integrationTools: AppstrateToolDefinition[] = [];
  let declaredConnections = 0;

  // Per-integration readiness (`GET /integrations`): `{ error }` when the specs cannot be read.
  let readiness: IntegrationReadiness | { error: string } | undefined;
  void (async () => {
    const specs = readIntegrationSpecsFromEnv();
    if (!specs?.length) return;
    declaredConnections = specs.length;
    readiness = new IntegrationReadiness(specs);
    const result = await bootIntegrations(
      specs,
      {
        platformApiUrl: config.platformApiUrl,
        runToken: config.runToken,
        ...(env.runId && { runId: env.runId }),
        callReporter,
        readiness,
        ...(env.givenNamespaces ? { givenNamespaces: true } : {}),
        ...(env.runnerResources ? { runnerResources: env.runnerResources } : {}),
        ...(env.upstreamProxy ? { upstreamProxy: env.upstreamProxy } : {}),
      },
      runtimeDeps,
      (adapter) => bootTeardown.adapterPrepared(adapter),
    );
    integrationTools = result.tools;
    bootTeardown.booted(result);
    logger.info("Integrations bootstrapped", {
      spawned: result.spawned,
      failed: result.failed,
      toolCount: result.tools.length,
    });
  })().catch((err) => {
    // A throw here (vs. a per-connection failure) means the whole boot pass blew up: every spec
    // reads `failed` on `GET /integrations`, never a silently empty toolset. Scrubbed for the same
    // reason as `integrations-boot.ts`' per-spec catch.
    const error = scrubSecretMaterial(err instanceof Error ? err.message : String(err));
    logger.error("Integration boot raised", { error });
    if (readiness instanceof IntegrationReadiness) readiness.bootFailed(error);
    else readiness = { error };
  });

  const app = createApp({
    config,
    ...(env.runId && { runId: env.runId }),
    blobStore: runtimeDeps.blobStore,
    mcpToolsProvider: () => integrationTools,
    flushCallJournal: () => callReporter.drain(),
    integrationsReadiness: () => readiness,
    workspaceBackend: workspaceBackendFor(env.workspace),
  });

  logger.info("Sidecar listening", {
    port: env.port,
    integrationsDeclared: declaredConnections,
  });
  return app;
}

// `parseSidecarEnv` refused a connect mode without a valid key.
const app = connectLoginJson ? startConnectMode(env.connectResultKey!) : startRunMode();

// `idleTimeout` mirrors `apps/api/src/index.ts` — value + rationale live
// in `SIDECAR_IDLE_TIMEOUT_SECONDS` so the test suite can pin the bound
// without booting this entry point (which has port-binding side effects).
export default {
  port: env.port,
  hostname: env.listenHost,
  fetch: app.fetch,
  idleTimeout: SIDECAR_IDLE_TIMEOUT_SECONDS,
};
