// SPDX-License-Identifier: Apache-2.0

/**
 * `appstrate run <bundle.afps>` — execute an AFPS bundle locally.
 *
 * Runs the bundle in-process via @appstrate/runner-pi → PiRunner. The
 * LLM API key is user-supplied (env var / flag); integration credentials
 * are resolved via the Appstrate instance (default), a local JSON file,
 * or disabled entirely.
 *
 * Isolation caveat: the bundle's tools execute on the caller's machine
 * with the caller's rights, and the prompt tells the agent so. This is the
 * right trade-off for a dev-loop CLI: the user is running their own code.
 * An untrusted agent runs on the instance (`--remote`), whose sandbox
 * isolates it.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  PiRunner,
  prepareBundleForPi,
  buildApiCallExtensionFactory,
  startSinkHeartbeat,
  type SinkHeartbeatHandle,
} from "@appstrate/runner-pi";
import { parsePiLoopEnv, type PiLoopOptions } from "@appstrate/runner-pi/loop-env";
import {
  READ_RESOURCE_TOOL,
  readResourceToolFactory,
} from "@appstrate/runner-pi/read-resource-tool";
import { getErrorMessage } from "@appstrate/core/errors";
import type { ConnectionOverrides } from "@appstrate/core/integration";
import {
  readBundleFromBuffer,
  readBundleFromFile,
  buildPlatformPromptInputs,
  bundleResourceKinds,
  readBundleResource,
  renderPlatformPrompt,
  type Bundle,
  type PlatformPromptOptions,
} from "@appstrate/afps-runtime/bundle";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import { resolveActiveProfileOrNull } from "../lib/config.ts";
import { resolveAuthContext, explicitApiKey, resolveApiKeyTarget, AuthError } from "../lib/api.ts";
import { exitWithError } from "../lib/ui.ts";
import { CLI_VERSION } from "../lib/version.ts";
import {
  resolveModel,
  resolvePresetModel,
  ModelResolutionError,
  type ModelSource,
} from "./run/model.ts";
import { createConsoleSink } from "./run/sink.ts";
import { launchOrderedSink } from "./run/transcript-order.ts";
import { resolveVerbosity } from "./run/format.ts";
import {
  buildIntegrationResolver,
  parseIntegrationMode,
  ResolverConfigError,
  ERR_LOCAL_REQUIRES_CREDS,
  ERR_REMOTE_REQUIRES_AUTH,
  type IntegrationMode,
  type RemoteResolverInputs,
  type LocalResolverInputs,
} from "./run/resolver.ts";
import {
  shouldReport,
  startReportSession,
  bundleIdentity,
  ReportConfigError,
  ReportStartError,
  localRunIntegrations,
  withoutIntegrations,
  type ReportMode,
  type ReportFallback,
  type ReportContext,
  type ReportSession,
  type ReportSource,
} from "./run/report.ts";
import { announceLaunch } from "./run/launch-warnings.ts";
import { CompositeSink, type HttpSink } from "@appstrate/afps-runtime/sinks";
import { transcriptEntryEvent, transcriptStep } from "@appstrate/afps-runtime/events";
import type { EventSink } from "@appstrate/afps-runtime/interfaces";
import { emptyRunResult } from "@appstrate/afps-runtime/runner";
import { loadSnapshotFile, mergeSnapshotIntoContext } from "./run/snapshot.ts";
import { buildRemoteMcpExtensions, type RemoteMcpExtensions } from "./run/remote-mcp.ts";
import {
  RequiredIntegrationUnavailableError,
  requireIntegrations,
  unsupportedIntegrations,
  type UnavailableIntegration,
} from "./run/required-integrations.ts";
import type { IntegrationApiCallResolver } from "@appstrate/afps-runtime/resolvers";
import { DRAFT_SELECTOR, PackageSpecError, PUBLISHED_SELECTOR } from "../lib/package-spec.ts";
import { parseRunTarget } from "./run/package-spec.ts";
import { fetchBundleForRun } from "./run/bundle-fetch.ts";
import {
  fetchRunConfigPayload,
  mergeRunConfig,
  type InheritedRunConfig,
} from "./run/inherit-config.ts";
import {
  resolveExecutionMode,
  validateOptsForMode,
  ExecutionModeError,
  type ExecutionMode,
} from "./run/mode.ts";
import { readAttachments } from "./run/attachments.ts";
import { runRemote } from "./run/remote-runner.ts";
import { resolveSignalPolicy, readStdinIsTty } from "./run/signal-policy.ts";
import {
  resolveLocalInput,
  resolveLocalMessage,
  validateLocalInput,
  type StoredInputLayer,
} from "./run/input.ts";
import { onShutdown, shutdownSignal, shutdownExitCode } from "../lib/shutdown.ts";

export interface RunCommandOptions {
  profile?: string;
  bundle: string;
  message?: string;
  attach?: string[];
  input?: string;
  inputFile?: string;
  snapshot?: string;
  integrations?: string;
  credsFile?: string;
  model?: string;
  modelApi?: string;
  modelSource?: string;
  llmApiKey?: string;
  runId?: string;
  output?: string;
  json?: boolean;
  apiKey?: string;
  /**
   * Register the run on the Appstrate instance and stream telemetry back via a signed sink.
   * `auto` (default): on when a profile or API key is available, off otherwise.
   * `true`: force on, fail if no context. `false`: console-only — the run's
   * credential-proxy calls are then made outside a run.
   */
  report?: ReportMode;
  /**
   * What to do when the initial `POST /api/runs/remote` fails.
   * `abort` (default) exits the command. `console` falls back silently.
   */
  reportFallback?: ReportFallback;
  /** Requested sink TTL in seconds. Server clamps to REMOTE_RUN_SINK_MAX_TTL_SECONDS. */
  sinkTtl?: number;
  /** `--connection`, folded per integration: the launch body's `connection_overrides`. */
  connectionOverrides?: ConnectionOverrides | undefined;
  /**
   * When true, ignore the per-space `run-config` (model /
   * generation / stored inputs) and rely only on flags + env vars + defaults. Useful
   * for deterministic CI runs where the space's persisted state
   * must not drift the run.
   */
  noInherit?: boolean;
  /**
   * Verbose tool-call rendering — pretty-print args + emit the full
   * truncated result (~2 KB). Mutually exclusive with `--quiet`.
   * Honoured only in human (non-`--json`) mode.
   */
  verbose?: boolean;
  /**
   * Quiet tool-call rendering — suppress per-tool name/args/result lines
   * entirely. Errors and final summary still print so the run is never
   * silent. Mutually exclusive with `--verbose`.
   */
  quiet?: boolean;
  /**
   * Force local in-process execution (PiRunner). Default rule: when a
   * package id is given (`@scope/agent`), the CLI runs the agent on the
   * pinned instance — pass `--local` to keep the historical dev-loop
   * behaviour where the bundle executes in the caller's shell. Mutually
   * exclusive with `--remote`. Path-mode bundles default to local
   * already, so `--local` is a no-op there.
   */
  local?: boolean;
  /**
   * Force remote execution on the pinned instance (same path as the
   * dashboard "Run" button). Default rule: id-mode is already remote,
   * so this flag mostly exists for symmetry. Path-mode bundles cannot
   * run remotely in v1 (they would need to be uploaded as inline runs);
   * passing `--remote` with a path target is rejected with a clear
   * error. Mutually exclusive with `--local`.
   */
  remote?: boolean;
  /**
   * Tri-state `--cancel-on-exit` / `--no-cancel-on-exit`: whether a
   * SIGINT/SIGTERM/SIGHUP cancels the platform-side run or merely
   * detaches from it. `undefined` (no flag) auto-resolves from `--json`
   * + stdin TTY — see `resolveSignalPolicy`. Remote-only: a local run
   * dies with the CLI regardless, so `validateOptsForMode` rejects the
   * flag in local mode.
   */
  cancelOnExit?: boolean | undefined;
}

export async function runCommand(opts: RunCommandOptions): Promise<void> {
  try {
    // Mode resolution happens BEFORE any I/O so flag-conflict errors
    // surface instantly without spinning up keyring / network. Target
    // parsing also has to live here — it is what `resolveExecutionMode`
    // keys off (id → remote default, path → local default).
    const target = parseRunTarget(opts.bundle);
    const executionMode: ExecutionMode = resolveExecutionMode(target, opts);
    validateOptsForMode(executionMode, opts);

    if (executionMode === "remote") {
      await runCommandRemote(opts, target);
    } else {
      await runCommandLocal(opts);
    }
  } catch (err) {
    exitWithError(err);
  }
}

async function runCommandLocal(opts: RunCommandOptions): Promise<void> {
  const piLoopOptions = piLoopOptionsFromShell(process.env);
  // ─── 1. Resolve integration mode + profile state ──────────────────
  const mode: IntegrationMode = parseIntegrationMode(opts.integrations);
  const target = parseRunTarget(opts.bundle);
  // Auto-default to `preset` when the user runs an agent by id (the
  // "UI parity" path) AND has a remote integration context. Path mode
  // keeps `env` as the default — local file = local execution = local
  // credentials. The user can always override via --model-source or
  // APPSTRATE_MODEL_SOURCE.
  const modelSource = parseModelSource(opts.modelSource, {
    autoPreset: target.kind === "id" && mode !== "none" && mode !== "local",
  });

  // Build integration resolver inputs FIRST so preset mode can reuse the
  // bearer token — they share the same auth surface.
  const resolverInputs = requireSpaceForLocalRun(await buildResolverInputs(mode, opts));

  // ─── 1a. Inherited run-config ────────────────────────────────────
  // When the user runs an agent by id with a remote integration context,
  // pull the per-space run-config so flags + env vars cascade over the
  // same persisted state the dashboard "Run" button uses. Skipped for
  // path-mode (local file, no platform handle) and for `--no-inherit`
  // (deterministic CI runs).
  const inheritedConfig = await maybeFetchRunConfig(target, resolverInputs, opts);

  // Apply inherited model id as the default model when the user did not
  // pass `--model` and there's no APPSTRATE_MODEL_ID env var. This lets the
  // CLI reproduce a UI run that selected a specific preset.
  const llmFlagsWithInheritance: RunCommandOptions =
    inheritedConfig.modelId && !opts.model && !process.env.APPSTRATE_MODEL_ID
      ? { ...opts, model: inheritedConfig.modelId }
      : opts;

  // ─── 2. Resolve the LLM (fails fast if no key) ─────────────────────
  //   env    — user-supplied credentials, no Appstrate call
  //   preset — preset id resolved via `/api/models`, LLM traffic routed
  //            through `/api/llm-proxy/<api>/*`, both with the run's bearer
  const {
    model,
    apiKey: llmApiKey,
    contextWindowAssumed,
  } = await resolveLlmConfig(modelSource, llmFlagsWithInheritance, resolverInputs);

  // ─── 3. Load the bundle ────────────────────────────────────────────
  // Two shapes share this path:
  //   - `appstrate run ./local.afps[-bundle]` → resolve as a path on disk.
  //   - `appstrate run @scope/agent[@spec]` → fetch from the pinned
  //     instance (with deps inlined) into memory only. The bytes are
  //     verified against the server's integrity header and discarded
  //     when the run finishes — no on-disk cache. Requires a remote
  //     integration mode so we already have the bearer token + spaceId in
  //     `resolverInputs`. An id without `@spec` fetches the latest
  //     published version, like every other surface; the author's working
  //     copy is reached by naming it (`@draft`), and the instance answers
  //     `403 draft_not_writable` to anyone who cannot write the package.
  const bundleSource = await resolveBundleSource(target, opts, resolverInputs);
  const bundle =
    bundleSource.kind === "path"
      ? await readBundleFromFile(bundleSource.path)
      : readBundleFromBuffer(bundleSource.bytes);
  const bundleLabel = bundleSource.label;

  // ─── 5. Parse input ────────────────────────────────────────────────
  // Layers 1-2 of the platform's input resolution, applied here because a
  // locally executed bundle never reaches the server's resolver: author
  // defaults (`default` in the manifest's `input` schema) always, plus the
  // per-space stored values and locks when the target is a REMOTE
  // package — that is what keeps `appstrate run @scope/agent` executing the
  // same agent with the same parameters the dashboard would. A bundle read
  // off disk has no space row behind it, so it stays
  // author-defaults-only; there is no inheritance to invent for it.
  //
  // Layers 3-4 stay server-owned: the remote execution path sends the
  // caller's input verbatim and lets the server run the whole chain, so
  // `resolveEffectiveInput` has exactly one implementation.
  const storedInput: StoredInputLayer | undefined = inheritedConfig.inherited
    ? { values: inheritedConfig.inputValues, lockedFields: inheritedConfig.lockedInputFields }
    : undefined;
  const message = resolveLocalMessage(bundle, opts.message, storedInput);
  const callerInput = await resolveInput(opts);
  const input = resolveLocalInput(bundle, callerInput, storedInput);
  validateLocalInput(bundle, input);

  // ─── 6. ExecutionContext + prompt inputs ──────────────────────────
  // Derive the full platform prompt (skills / integrations / schemas /
  // output) from the bundle. The `output` tool is built by the PiRunner from
  // the declared output schema (`outputSchema` option below).
  //
  // `--snapshot` seeds `memories` / `history` / `state` onto the
  // context so dev-loop replays
  // work — agent authors can re-use the same fixture files.
  const runId = opts.runId ?? `cli_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const baseContext: ExecutionContext = {
    runId,
    input,
    memories: [],
  };
  const snapshot = opts.snapshot ? await loadSnapshotFile(path.resolve(opts.snapshot)) : {};
  const context = mergeSnapshotIntoContext(baseContext, snapshot);
  // Refused before a run is registered on the instance, which would record it failed. The task
  // does not depend on which integrations get wired.
  renderLocalPrompt(cliPromptInputs(bundle, context, [], new Set(), message));
  // `--integrations none` is the caller's choice to run without them: a required one does not stop
  // the run, and one it does not serve is not warned about.
  const enforceRequired = mode !== "none";
  if (enforceRequired) requireIntegrations(bundle, unsupportedIntegrations(bundle));
  // `--verbose` / `--quiet` are mutually exclusive (commander does not
  // enforce this for us — we treat the combination as user error).
  if (opts.verbose && opts.quiet) {
    throw new Error("--verbose and --quiet are mutually exclusive");
  }

  // ─── 6a. Optional: register run + build reporting session ─────────
  const reportSession = await resolveReportSession(
    opts,
    bundle,
    bundleSource,
    resolverInputs,
    callerInput,
  );

  // ─── 6b. Build the integration api_call resolver ──────────────────
  // Serverless `apiCall` integrations (the unified integration
  // surface) get credential-injected HTTP calls; the resolver yields one
  // `{ns}__api_call` tool per integration.
  const effectiveResolverInputs =
    resolverInputs && reportSession
      ? appendResolverHeaders(resolverInputs, reportSession.proxyHeaders)
      : resolverInputs;
  const integrationResolver = buildIntegrationResolver(mode, effectiveResolverInputs);

  // The integrations the platform bound this run to none of: told to the agent, tools withheld.
  // One that gives the run its workspace is served here by Pi's own tools, never withheld.
  const { served: servedLocally, unavailable } = localRunIntegrations(
    bundle,
    reportSession?.warnings ?? [],
  );
  const boundBundle = withoutIntegrations(
    bundle,
    unavailable.map((entry) => entry.id),
  );
  // What this run does not serve of the others: the instance's reason stands for the ones above.
  const unsupported = unsupportedIntegrations(boundBundle, { apiCalls: mode !== "none" });

  // ─── 7. Temp workspace + extension prep ────────────────────────────
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "appstrate-run-"));
  await prepareBundleForPi(bundle, { workspaceDir });

  // ─── 8. Cancellation wiring ───────────────────────────────────────
  // The CLI's central shutdown coordinator owns SIGINT/SIGTERM/SIGHUP
  // and exposes a single AbortSignal we pass to the runner. Cleanup
  // (heartbeat stop, safety-net finalize POST, MCP connections close,
  // workspace teardown) is factored into one idempotent function and registered as a shutdown
  // hook AND awaited from the `finally` below. The coordinator awaits
  // the hook before exiting, so the platform sees an explicit
  // `cancelled` finalize instead of waiting on the heartbeat watchdog
  // (~60s). On the success / non-signal-error path the `finally` runs
  // the same cleanup; the idempotency guard makes both paths safe.
  if (!opts.json) {
    const onAbort = (): void => {
      process.stderr.write(`\nshutdown received, cancelling run...\n`);
    };
    shutdownSignal.addEventListener("abort", onAbort, { once: true });
  }

  // ─── 9. Run ───────────────────────────────────────────────────────
  const verbosity = resolveVerbosity({
    verbose: opts.verbose,
    quiet: opts.quiet,
    envValue: process.env.APPSTRATE_VERBOSE,
  });
  const consoleSink = createConsoleSink({
    json: opts.json,
    outputPath: opts.output,
    verbosity,
  });
  // Track whether finalize was already sent to the HttpSink so the
  // CLI's safety-net finalize in the cleanup doesn't double-post.
  // PiRunner finalises itself on success and on non-abort errors, but
  // explicitly does NOT on cancellation — and any throw during setup
  // (integration extension build, sink heartbeat, …) bypasses
  // PiRunner entirely. Without this safety net the run sits open
  // until the watchdog times out.
  const runnerFinalize = reportSession ? attachFinalizeTracker(reportSession.httpSink) : null;
  const sink = launchOrderedSink(
    reportSession ? new CompositeSink([consoleSink, reportSession.httpSink]) : consoleSink,
  );
  announceLaunch({
    type: "appstrate.report.started",
    json: opts.json,
    bundleLabel,
    instance: resolverInputsInstance(resolverInputs),
    run: reportSession,
    writeStdout: (chunk) => process.stdout.write(chunk),
    writeStderr: (chunk) => process.stderr.write(chunk),
  });

  // Lifted out of the `try` so the cleanup hook can stop the heartbeat and
  // close the MCP connections whether or not the runner ever started. The
  // shutdown coordinator can fire during setup (between here and `runner.run`),
  // a connection build still in flight included.
  let heartbeat: SinkHeartbeatHandle | null = null;
  let integrationToolsBuild: ReturnType<typeof buildIntegrationTools> | undefined;
  /** What the run is finalized with on the instance when a required integration did not start. */
  let requiredFailure: RequiredIntegrationUnavailableError | undefined;

  let cleanupPromise: Promise<void> | null = null;
  const runCleanup = (): Promise<void> => {
    // Idempotency: both the shutdown coordinator (on signal) and the
    // outer `finally` (on completion / error) call this. Returning the
    // same promise to both keeps each call site awaiting the real work,
    // even when they overlap.
    if (cleanupPromise !== null) return cleanupPromise;
    cleanupPromise = (async (): Promise<void> => {
      heartbeat?.stop();
      // Steps held for a user message the run never reached (a cancel, a setup failure): handed
      // over before the run is closed, so neither the output nor the transcript loses them.
      const heldFlushed = sink.flush().catch((err: unknown) => {
        if (!opts.json)
          process.stderr.write(`warn: event delivery failed: ${getErrorMessage(err)}\n`);
      });
      // Safety-net finalize: notify the platform immediately on cancel
      // or setup-time failure. Cheap (single signed POST), idempotent
      // (server CAS on `sink_closed_at IS NULL`), and turns a 60-second
      // watchdog wait into an instant transition. Best-effort — if it
      // fails, the watchdog still backs us up.
      //
      // A finalize the runner already started (still in flight on a signal)
      // carries the real outcome: it gets the same budget instead.
      //
      // Bounded by `SAFETY_NET_FINALIZE_TIMEOUT_MS`: under the coordinator's own 10-s
      // ceiling, with headroom for the filesystem teardown that follows.
      if (reportSession && runnerFinalize) {
        const aborted = shutdownSignal.aborted;
        const pending =
          runnerFinalize() ??
          heldFlushed.then(() =>
            reportSession.httpSink.finalize({
              ...emptyRunResult(),
              status: aborted ? "cancelled" : "failed",
              error: {
                message: aborted
                  ? "Runner cancelled by user (CLI received signal)."
                  : (requiredFailure?.message ??
                    "Runner exited before completion (CLI bootstrap or teardown error)."),
              },
            }),
          );
        await finalizeWithin(reportSession.httpSink, pending, SAFETY_NET_FINALIZE_TIMEOUT_MS).catch(
          (err) => {
            if (!opts.json) {
              process.stderr.write(`warn: finalize failed: ${getErrorMessage(err)}\n`);
            }
          },
        );
      } else {
        await heldFlushed;
      }
      // The run is over: no report request may outlive it, or a stalled
      // platform would keep the process from exiting.
      reportSession?.httpSink.abort(new Error("run ended"));
      await (await integrationToolsBuild?.catch(() => undefined))?.remoteMcp.close();
      await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
    })();
    return cleanupPromise;
  };

  const unregisterCleanup = onShutdown(runCleanup);

  try {
    // ─── 9a. Integration tools ─────────────────────────────────────────
    // One `{ns}__api_call` tool per serverless `apiCall` integration, the
    // integration resolver injecting its credential: the same surface as the
    // `{ns}__api_call` tool of a run the platform executes, so prompts are
    // identical regardless of execution mode. Then the MCP tools of the unauthenticated
    // remote integrations: no credential to inject, so the CLI connects to
    // `source.remote.url` itself (to the run's MCP server on the instance for an
    // integration bound to the runtime) and exposes each selected tool as
    // `{ns}__{tool}`, as the sidecar does. A server it cannot reach within the
    // startup timeout leaves that integration unavailable; the run starts, unless the agent
    // requires it.
    const emittedRunId = reportSession?.runId ?? runId;
    integrationToolsBuild = buildIntegrationTools({
      bundle: boundBundle,
      integrationResolver,
      ...(reportSession
        ? {
            runToolsMcp: {
              url: reportSession.mcpUrl,
              runSecret: reportSession.runSecret,
            },
          }
        : {}),
      runId: emittedRunId,
      workspace: workspaceDir,
      signal: shutdownSignal,
    });
    const { apiCall, remoteMcp, factories: extensionFactories } = await integrationToolsBuild;
    if (!opts.json) {
      if (apiCall.factories.length > 0) {
        process.stderr.write(`→ wired ${apiCall.factories.length} integration api_call tool(s)\n`);
      }
      if (remoteMcp.factories.length > 0) {
        process.stderr.write(`→ wired ${remoteMcp.factories.length} remote MCP tool(s)\n`);
      }
      process.stderr.write(
        unavailableIntegrationLines(
          [...(enforceRequired ? unsupported : []), ...remoteMcp.unavailable],
          apiCall.integrationIds,
        ),
      );
    }
    await emitToolReports(sink, emittedRunId, remoteMcp);
    const notStarted = [...unavailable, ...unsupported, ...remoteMcp.unavailable];
    // A shutdown aborts the connections in flight: it owns how the run ends.
    if (enforceRequired && !shutdownSignal.aborted) requireIntegrations(bundle, notStarted);
    // The catalog lists only integrations the agent can call.
    const promptInputs = cliPromptInputs(
      bundle,
      context,
      notStarted,
      new Set([...apiCall.integrationIds, ...remoteMcp.integrationIds, ...servedLocally]),
      message,
    );

    // Start the sink liveness heartbeat when reporting to a platform.
    // The `@appstrate/runner-pi` helper: POSTs to the run's heartbeat link over
    // the same HMAC channel, bumps `runs.last_heartbeat_at`, the server
    // watchdog sweeps rows whose heartbeat slipped past the threshold
    // and finalises them as `failed`. A local-only CLI run (no
    // reportSession) has no platform to talk to — skip.
    if (reportSession) {
      heartbeat = startSinkHeartbeat({
        url: reportSession.heartbeatUrl,
        runSecret: reportSession.runSecret,
        onError: (err) => {
          if (!opts.json) {
            process.stderr.write(`warn: heartbeat failed: ${getErrorMessage(err)}\n`);
          }
        },
      });
    }

    const runner = new PiRunner({
      model,
      apiKey: llmApiKey,
      ...(contextWindowAssumed ? { contextWindowAssumed } : {}),
      ...(typeof inheritedConfig.generation?.temperature === "number"
        ? { temperature: inheritedConfig.generation.temperature }
        : {}),
      ...(inheritedConfig.generation?.reasoning_level != null
        ? { thinkingLevel: inheritedConfig.generation.reasoning_level }
        : {}),
      ...renderLocalPrompt(promptInputs),
      agentPrompt: promptInputs.template,
      cwd: workspaceDir,
      agentDir: path.join(workspaceDir, ".pi-agent"),
      extensionFactories: [...extensionFactories, ...integrationDocReader(bundle)],
      toolBudget: null,
      // The process start: the boot time shown covers imports and the warm-up above.
      launch: { startedAt: Math.round(performance.timeOrigin), phases: {} },
      authStoragePath: path.join(workspaceDir, ".pi-auth.json"),
      // Its presence gives the run the `output` tool, registered by the PiRunner.
      ...(promptInputs.outputSchema ? { outputSchema: promptInputs.outputSchema } : {}),
      ...piLoopOptions,
    });

    await runner.run({
      bundle,
      context,
      eventSink: sink,
      signal: shutdownSignal,
    });
  } catch (err) {
    if (err instanceof RequiredIntegrationUnavailableError) requiredFailure = err;
    throw err;
  } finally {
    unregisterCleanup();
    // Swallow cleanup failures: every async op inside `runCleanup` has
    // its own `.catch`, so the only way the IIFE rejects is a sync throw
    // from `heartbeat?.stop()`. If that happens on the signal path,
    // propagating the rejection would race with — and beat, since
    // commander's path has fewer microtask hops — the coordinator's
    // `process.exit(<signal code>)`, silently turning a user cancel into exit 1.
    // Surface the failure on stderr instead so it remains visible, but
    // don't compete for the exit code.
    await runCleanup().catch((err) => {
      if (!opts.json) {
        process.stderr.write(`warn: cleanup failed: ${getErrorMessage(err)}\n`);
      }
    });
  }

  // Defense in depth: the coordinator owns the exit on the signal path
  // (it awaits `runCleanup` via the registered hook, then calls
  // `process.exit(…)`), and a microtask analysis says its exit fires
  // before node's natural exit. But that ordering is fragile — a future
  // change inside `coordinator.trigger` that adds an extra `await` could
  // flip the race. This guard is a no-op if the coordinator already
  // exited, and a backstop if it hasn't. The code comes from the
  // coordinator so SIGTERM reports 143 and SIGHUP 129, not a blanket 130.
  if (shutdownSignal.aborted) process.exit(shutdownExitCode());
}

// ---------------------------------------------------------------------------
// Remote execution path
// ---------------------------------------------------------------------------

/**
 * Trigger a run on the pinned Appstrate instance and tail it to terminal
 * status. This is the dashboard-parity path: the platform runs the agent,
 * isolates its tools, and keeps the run record natively. The CLI's role is reduced to (a) translating flags into a
 * trigger payload, (b) printing logs as they arrive via the local
 * console sink, and (c) reporting the final status with the right exit
 * code.
 *
 * Caller invariants enforced upstream by `resolveExecutionMode`:
 *   - `target.kind === "id"` (path targets rejected with
 *     `ExecutionModeError` before reaching here)
 *   - local-only flags rejected by `validateOptsForMode`
 */
async function runCommandRemote(
  opts: RunCommandOptions,
  target: ReturnType<typeof parseRunTarget>,
): Promise<void> {
  if (target.kind !== "id") {
    // The dispatcher in runCommand() routes path targets to local mode,
    // so this is unreachable from the CLI. Keeping a typed early-exit
    // (rather than a non-null assertion) lets the type narrowing flow
    // through the rest of the function without `as` casts.
    throw new ExecutionModeError("remote mode requires an `@scope/agent` package id");
  }

  // Before the credentials, whose refresh would already be a request.
  const attachments = await readAttachments(opts.attach ?? []);

  // `buildResolverInputs("remote", …)` always returns a `RemoteResolverInputs`
  // (with `bearerToken`) or throws — the `null` / `LocalResolverInputs`
  // branches are reserved for `mode === "local"` / `"none"`.
  const resolverInputs = (await buildResolverInputs("remote", opts)) as RemoteResolverInputs;

  // Parse `--input` / `--input-file`. The platform validates the input
  // against the agent's manifest schema server-side, so we send the
  // flag values verbatim — no client-side schema check.
  const input = await resolveInput(opts);

  // Idempotency: a stable per-invocation key so trigger retries don't
  // create duplicate runs. `--run-id` is honoured so the user can safely
  // re-run with the same id (server replays the stored response).
  const idempotencyKey =
    opts.runId ?? `cli_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const bundleLabel = `${target.packageId}${target.spec ? `@${target.spec}` : ""}`;

  // What a signal means for the run we're about to trigger. Resolved
  // before the trigger so the decision is fixed for the whole tail — a
  // signal arriving mid-run can't race a re-probe of the TTY.
  const onSignal = resolveSignalPolicy({
    cancelOnExit: opts.cancelOnExit,
    json: opts.json ?? false,
    stdinIsTty: readStdinIsTty(),
  });

  const outcome = await runRemote(
    {
      instance: resolverInputs.instance,
      bearerToken: resolverInputs.bearerToken,
      spaceId: resolverInputs.spaceId,
      orgId: resolverInputs.orgId,
      scope: target.scope,
      name: target.name,
      spec: target.spec,
      message: opts.message,
      attachments,
      input,
      ...(opts.model != null ? { modelId: opts.model } : {}),
      ...(opts.connectionOverrides ? { connectionOverrides: opts.connectionOverrides } : {}),
      idempotencyKey,
      json: opts.json ?? false,
      ...(opts.output != null ? { outputPath: opts.output } : {}),
      bundleLabel,
      onSignal,
    },
    shutdownSignal,
  );

  // A detached run has no terminal status, so there is nothing to map to
  // an exit code — the signal that caused the detach owns it (backstop
  // below). Setting `process.exitCode = 1` here would report a failure
  // for a run that is very likely about to succeed.
  if (outcome.kind === "terminal") {
    // Match the local path: a non-success terminal status sets
    // `process.exitCode` so shell `&& chain` works. The shutdown
    // coordinator owns the signal exit; we only mark for the
    // natural-completion path.
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
  }

  // Defense-in-depth backstop matching the local path: if the abort
  // fired between `runRemote` returning and us getting here, exit with
  // the signal's own code so the CLI doesn't claim natural completion.
  if (shutdownSignal.aborted) process.exit(shutdownExitCode());
}

/**
 * Patch an HttpSink's `finalize` in place so the caller can tell
 * whether it has already been invoked (by the runner, mid-run). The
 * CLI uses this to avoid double-finalizing from its `finally` safety
 * net. Returns a getter for the first finalize's promise (null until one
 * starts) — callers keep using the original sink reference.
 */
function attachFinalizeTracker(sink: HttpSink): () => Promise<void> | null {
  let first: Promise<void> | null = null;
  const original = sink.finalize.bind(sink);
  sink.finalize = (result) => {
    const sent = original(result);
    first ??= sent;
    return sent;
  };
  return () => first;
}

/**
 * Cap on the safety-net finalize POST: HttpSink retries with backoff and Bun's
 * `fetch` has no default timeout, so a dead platform could hold the CLI open
 * after Ctrl-C. The run watchdog (60s default) covers what is abandoned here.
 */
const SAFETY_NET_FINALIZE_TIMEOUT_MS = 5_000;

/**
 * Wait for `pending`, a finalize through `sink`, aborting the sink once
 * `timeoutMs` has passed: the request and its retries are cancelled, so
 * nothing is left running.
 */
async function finalizeWithin(
  sink: HttpSink,
  pending: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  const timer = setTimeout(
    () => sink.abort(new Error(`finalize POST timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    await pending;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve the effective `--model-source`. Exported for unit tests.
 * Precedence: explicit flag > `APPSTRATE_MODEL_SOURCE` env > auto.
 * Auto picks `preset` when the caller passes `{ autoPreset: true }`
 * (id-mode + remote integration context, the UI-parity path) and `env`
 * otherwise (local file, or any local-credentials run).
 */
export function parseModelSource(
  raw: string | undefined,
  opts: { autoPreset?: boolean } = {},
): ModelSource {
  // Explicit flag wins over env var wins over auto-detection. The auto
  // default kicks in only when neither is set: id-mode + remote → preset
  // (UI parity), everything else → env (local credentials).
  const explicit = raw ?? process.env.APPSTRATE_MODEL_SOURCE;
  if (!explicit) {
    return opts.autoPreset ? "preset" : "env";
  }
  const value = explicit.toLowerCase();
  if (value === "env" || value === "preset") return value;
  throw new ModelResolutionError(
    `Unknown --model-source "${raw}"`,
    "Accepted values: env, preset. Default: preset for `appstrate run @scope/agent` against a remote instance, env otherwise.",
  );
}

async function resolveLlmConfig(
  source: ModelSource,
  opts: RunCommandOptions,
  resolverInputs: RemoteResolverInputs | LocalResolverInputs | null,
): ReturnType<typeof resolveModel> extends infer T ? Promise<T> : never;
async function resolveLlmConfig(
  source: ModelSource,
  opts: RunCommandOptions,
  resolverInputs: RemoteResolverInputs | LocalResolverInputs | null,
) {
  if (source === "env") {
    return resolveModel({
      modelApi: opts.modelApi,
      model: opts.model,
      llmApiKey: opts.llmApiKey,
    });
  }
  // source === "preset" — the LLM proxy is remote-only; it needs an
  // Appstrate bearer token, which lives in the remote resolver inputs.
  if (!resolverInputs || !("bearerToken" in resolverInputs)) {
    throw new ModelResolutionError(
      "--model-source preset requires remote integration mode",
      "Remove --integrations=none/local, or use --model-source env with your own LLM key.",
    );
  }
  // An API key carries its org; a profile's token names it in `X-Org-Id`.
  if (!resolverInputs.orgId && !explicitApiKey(opts.apiKey)) {
    throw new ModelResolutionError(
      "--model-source preset requires a profile with an organization pinned",
      "Run `appstrate org switch` to select one.",
    );
  }
  return resolvePresetModel({
    modelId: opts.model,
    instance: resolverInputs.instance,
    bearerToken: resolverInputs.bearerToken,
    orgId: resolverInputs.orgId,
  });
}

/**
 * The run's integration tools in one allocation: the `{ns}__api_call` tools, then the remote MCP
 * tools past the names those hold. `factories` is every tool factory the runner is given.
 */
export async function buildIntegrationTools(
  opts: Omit<Parameters<typeof buildRemoteMcpExtensions>[0], "takenToolNames"> & {
    integrationResolver: IntegrationApiCallResolver;
    runId: string;
  },
) {
  const { integrationResolver, runId, ...remoteOptions } = opts;
  const apiCall = await buildApiCallExtensionFactory({
    bundle: opts.bundle,
    integrationResolver,
    runId,
    workspace: opts.workspace,
  });
  const remoteMcp = await buildRemoteMcpExtensions({
    ...remoteOptions,
    takenToolNames: apiCall.toolNames,
  });
  return { apiCall, remoteMcp, factories: [...apiCall.factories, ...remoteMcp.factories] };
}

/**
 * The stderr warning of each integration the run starts without, or with its `api_call` alone
 * (`apiCallIds`), its cause indented below.
 */
export function unavailableIntegrationLines(
  entries: readonly UnavailableIntegration[],
  apiCallIds: ReadonlySet<string>,
): string {
  return entries
    .map(({ id, reason, detail }) => {
      const extent = apiCallIds.has(id)
        ? "partly unavailable, only its api_call works"
        : "unavailable";
      return `warn: integration ${id} ${extent}: ${reason}\n` + (detail ? `  ${detail}\n` : "");
    })
    .join("");
}

/**
 * The prompt a local run sends. The platform refuses an agent with no prompt at readiness; a
 * bundle run here is not checked, and its task would be a blank user message.
 */
export function renderLocalPrompt(inputs: Parameters<typeof renderPlatformPrompt>[0]) {
  const prompt = renderPlatformPrompt(inputs);
  if (prompt.task.trim() === "") {
    throw new Error(
      "The agent's prompt (prompt.md) is empty and the run has neither a message nor an input to " +
        "give it a task: write the prompt, or pass one of them.",
    );
  }
  return prompt;
}

/**
 * One `warning` step per reduced tool and per tool not exposed: local JSONL, human output and the
 * platform's transcript.
 */
export async function emitToolReports(
  sink: EventSink,
  runId: string,
  { reducedTools, excludedTools }: Pick<RemoteMcpExtensions, "reducedTools" | "excludedTools">,
) {
  for (const entry of reducedTools) {
    await sink.handle(
      transcriptEntryEvent(
        runId,
        transcriptStep("warning", "warn", {
          message: `Tool ${entry.name} (${entry.namespace}: ${JSON.stringify(entry.originalName)}) descriptor reduced: ${entry.reduced.join(", ")}`,
          code: "tool_descriptor_reduced",
          name: entry.name,
          namespace: entry.namespace,
          original_name: entry.originalName,
          reduced: entry.reduced,
        }),
      ),
    );
  }
  for (const { selected, ...entry } of excludedTools) {
    await sink.handle(
      transcriptEntryEvent(
        runId,
        transcriptStep("warning", selected ? "warn" : "info", {
          message: `Tool ${entry.namespace}: ${JSON.stringify(entry.originalName)} not exposed (${entry.reason}${entry.detail ? `: ${entry.detail}` : ""})`,
          code: "tool_rejected",
          namespace: entry.namespace,
          original_name: entry.originalName,
          reason: entry.reason,
          ...(entry.detail ? { detail: entry.detail } : {}),
        }),
      ),
    );
  }
}

/**
 * Prompt inputs of a local run. The integrations catalog lists only the ones
 * the run wired tools for, plus the ones it serves with Pi's own tools
 * (`localRunIntegrations`), so the agent is never pointed at the doc of an
 * integration it cannot call. One of `unavailable` that is wired all the same has
 * its `api_call` and not its server's tools: it stays in the catalog, which says so.
 */
export function cliPromptInputs(
  bundle: Bundle,
  context: ExecutionContext,
  unavailable: ReadonlyArray<{ id: string; reason: string }>,
  wiredIntegrationIds: ReadonlySet<string>,
  message?: string,
): PlatformPromptOptions {
  const withoutServer = new Set(unavailable.map(({ id }) => id));
  const inputs = buildPlatformPromptInputs(bundle, context, {
    platformName: "Appstrate CLI",
    resourceReadTool: READ_RESOURCE_TOOL,
    unavailableIntegrations: unavailable.filter(({ id }) => !wiredIntegrationIds.has(id)),
    availableIntegrationIds: wiredIntegrationIds,
    message,
  });
  return {
    ...inputs,
    integrations: inputs.integrations?.map((entry) =>
      withoutServer.has(entry.id) ? { ...entry, withoutServerTools: true } : entry,
    ),
  };
}

/** `read_resource` over the bundle's integration docs (`integration://…`), when it ships one. */
function integrationDocReader(bundle: Bundle) {
  if (!bundleResourceKinds(bundle).integrations) return [];
  return [
    readResourceToolFactory({
      description:
        "Read an integration's documentation by its URI (`integration://…`). Returns a range of " +
        "characters with the offset to continue from and the total size, or, with `pattern`, the " +
        "lines that contain a literal text.",
      resolve: async (uri) => readBundleResource(bundle, uri),
      toolBudget: null,
      hasWorkspace: true,
    }),
  ];
}

async function buildResolverInputs(
  mode: IntegrationMode,
  opts: RunCommandOptions,
): Promise<RemoteResolverInputs | LocalResolverInputs | null> {
  if (mode === "none") return null;
  if (mode === "local") {
    if (!opts.credsFile) {
      throw new ResolverConfigError(
        ERR_LOCAL_REQUIRES_CREDS.message,
        ERR_LOCAL_REQUIRES_CREDS.hint,
      );
    }
    return { credsFilePath: path.resolve(opts.credsFile) };
  }

  // Remote mode — two independent credential paths, checked in order:
  //
  //   1. Headless: an explicit `apst_…` API key via `--api-key` or
  //      `APPSTRATE_API_KEY`, with `APPSTRATE_INSTANCE` (or a profile's
  //      instance). The key pins its org and space server-side: only
  //      `APPSTRATE_ORG_ID` / `APPSTRATE_SPACE_ID` name them, never the
  //      profile. This is the flow CI runners and the GitHub Action take.
  //   2. Interactive: a device-flow JWT from `appstrate login`, pulled
  //      from the keyring via `resolveAuthContext` (silent refresh
  //      against `/api/auth/cli/token` included). The profile also
  //      supplies `instance` + `spaceId`.
  //
  // Mixing the two is rejected — an explicit env-var API key overrides
  // the profile credential entirely so there's no ambiguity about which
  // principal the platform audit log will record.
  let headlessApiKey: string | undefined;
  try {
    headlessApiKey = explicitApiKey(opts.apiKey);
  } catch (err) {
    throw new ResolverConfigError(
      err instanceof Error ? err.message : String(err),
      "Pass a valid apst_… key via --api-key or APPSTRATE_API_KEY",
    );
  }
  if (headlessApiKey) {
    return buildHeadlessRemoteInputs(headlessApiKey, opts);
  }
  return buildInteractiveRemoteInputs(opts);
}

async function buildHeadlessRemoteInputs(
  apiKey: string,
  opts: RunCommandOptions,
): Promise<RemoteResolverInputs> {
  const { instance } = await resolveApiKeyTarget(opts.profile);
  // Never the profile's pins: a header that disagrees with the key is a 403.
  const spaceId = process.env.APPSTRATE_SPACE_ID || undefined;
  const orgId = process.env.APPSTRATE_ORG_ID || undefined;

  if (!instance) {
    throw new ResolverConfigError(
      "No Appstrate instance URL",
      "Set APPSTRATE_INSTANCE, or run `appstrate login` to pin a profile",
    );
  }

  return {
    instance,
    bearerToken: apiKey,
    ...(spaceId ? { spaceId } : {}),
    ...(orgId ? { orgId } : {}),
  };
}

/** Remote inputs whose space is known: a local run names it in paths and bodies. */
type SpacedRemoteResolverInputs = RemoteResolverInputs & { spaceId: string };

/**
 * A local run reads the space's run-config, registers its run record and calls the
 * credential proxy, all of which name the space. An API key leaves it unset unless
 * `APPSTRATE_SPACE_ID` spells it out; a remote run needs no id (the key pins it).
 */
function requireSpaceForLocalRun(
  inputs: RemoteResolverInputs | LocalResolverInputs | null,
): SpacedRemoteResolverInputs | LocalResolverInputs | null {
  if (!inputs || !("bearerToken" in inputs)) return inputs;
  if (!inputs.spaceId) {
    throw new ResolverConfigError(
      "No space id for a local run",
      "Set APPSTRATE_SPACE_ID to the space the API key is pinned to",
    );
  }
  return { ...inputs, spaceId: inputs.spaceId };
}

async function buildInteractiveRemoteInputs(
  opts: RunCommandOptions,
): Promise<RemoteResolverInputs> {
  const resolved = await resolveActiveProfileOrNull(opts.profile);
  const profile = resolved?.profile;
  if (!resolved || !profile) {
    throw new ResolverConfigError(ERR_REMOTE_REQUIRES_AUTH.message, ERR_REMOTE_REQUIRES_AUTH.hint);
  }
  if (!profile.spaceId) {
    throw new ResolverConfigError(
      `Profile "${resolved.profileName}" has no space pinned`,
      "Run `appstrate space switch` to select one",
    );
  }

  // `resolveAuthContext` performs a proactive silent refresh when the
  // access token is within the expiry margin, and scrubs the keyring on
  // terminal `invalid_grant`. A transient network failure bubbles as an
  // AuthError and stops the run before any bundle work starts.
  try {
    const ctx = await resolveAuthContext(resolved.profileName);
    return {
      instance: ctx.instance,
      bearerToken: ctx.accessToken,
      spaceId: profile.spaceId,
      orgId: profile.orgId,
    };
  } catch (err) {
    if (err instanceof AuthError) throw new ResolverConfigError(err.message);
    throw err;
  }
}

async function resolveInput(opts: RunCommandOptions): Promise<Record<string, unknown>> {
  if (opts.inputFile) {
    const abs = path.resolve(opts.inputFile);
    const raw = await fs.readFile(abs, "utf8");
    return safeParseJson(raw, `--input-file ${opts.inputFile}`);
  }
  if (opts.input) return safeParseJson(opts.input, "--input");
  return {};
}

function safeParseJson(raw: string, source: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${source} must be a JSON object`);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Error(`${source} is not valid JSON: ${err.message}`, { cause: err });
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// --report wiring
// ---------------------------------------------------------------------------

/**
 * The run registered on the instance, or null for a console-only run: reporting off, or a
 * failed registration `--report-fallback console` degrades. `--connection` is refused on a
 * console-only run, with the failure when there was one: its credential-proxy calls are made
 * outside a run, where nothing carries the pick.
 */
async function resolveReportSession(
  opts: RunCommandOptions,
  bundle: Awaited<ReturnType<typeof readBundleFromFile>>,
  bundleSource: BundleSource,
  resolverInputs: SpacedRemoteResolverInputs | LocalResolverInputs | null,
  callerInput: Record<string, unknown>,
): Promise<ReportSession | null> {
  let session: ReportSession | null = null;
  let failure: ReportConfigError | ReportStartError | null = null;
  try {
    session = await registerReportSession(opts, bundle, bundleSource, resolverInputs, callerInput);
  } catch (err) {
    if (!(err instanceof ReportConfigError || err instanceof ReportStartError)) throw err;
    if (opts.reportFallback !== "console") throw err;
    failure = err;
  }
  if (!session && opts.connectionOverrides) {
    const integrations = parseIntegrationMode(opts.integrations);
    throw new ReportConfigError(
      "--connection names a connection for the run registered on the instance, and no run is registered",
      failure
        ? `Cause: ${failure.message}`
        : integrations === "remote"
          ? "Run with reporting on (a profile or API key, no --report=false), or drop --connection."
          : `Cause: --integrations ${integrations} resolves no connection on the instance, so --connection has nothing to name. Drop --integrations or drop --connection.`,
    );
  }
  if (failure && !opts.json) {
    if (failure instanceof ReportConfigError) {
      process.stderr.write(`warn: ${failure.message} — reporting disabled\n`);
    } else {
      process.stderr.write(`warn: remote reporting failed — falling back to console-only\n`);
      process.stderr.write(`  ${failure.message}\n`);
    }
  }
  return session;
}

/** Null when reporting is off; throws what {@link resolveReportSession} may degrade. */
async function registerReportSession(
  opts: RunCommandOptions,
  bundle: Awaited<ReturnType<typeof readBundleFromFile>>,
  bundleSource: BundleSource,
  resolverInputs: SpacedRemoteResolverInputs | LocalResolverInputs | null,
  callerInput: Record<string, unknown>,
): Promise<ReportSession | null> {
  const mode: ReportMode = opts.report ?? "auto";
  const fallback: ReportFallback = opts.reportFallback ?? "abort";

  const reportCtx =
    resolverInputs && "bearerToken" in resolverInputs
      ? ({
          instance: resolverInputs.instance,
          bearerToken: resolverInputs.bearerToken,
          spaceId: resolverInputs.spaceId,
          orgId: resolverInputs.orgId ?? null,
        } satisfies ReportContext)
      : null;

  if (!shouldReport(mode, reportCtx) || !reportCtx) return null;

  // The bundle is sourced one of two ways:
  //   - From a local file (path mode) → we have no registry handle, so
  //     the run is genuinely ad-hoc and `kind: "inline"` is correct.
  //   - Fetched by id from the registry → the server already owns the
  //     manifest+prompt; declare the package directly via
  //     `kind: "registry"` for deterministic attribution.
  const reportSource: ReportSource =
    bundleSource.kind === "bytes"
      ? {
          kind: "registry",
          bundle,
          packageId: bundleSource.packageId,
          stage: bundleSource.registryStage,
          ...(bundleSource.spec ? { spec: bundleSource.spec } : {}),
          ...(bundleSource.integrity ? { integrity: bundleSource.integrity } : {}),
        }
      : { kind: "inline", bundle };

  return startReportSession(
    reportSource,
    reportCtx,
    {
      mode,
      fallback,
      input: callerInput,
      message: opts.message,
      ttlSeconds: opts.sinkTtl,
      connectionOverrides: opts.connectionOverrides,
    },
    {
      os: `${process.platform} ${process.arch}`,
      cliVersion: CLI_VERSION,
      bundle: bundleIdentity(bundle),
    },
  );
}

function appendResolverHeaders(
  inputs: RemoteResolverInputs | LocalResolverInputs,
  extra: Record<string, string>,
): RemoteResolverInputs | LocalResolverInputs {
  if (!("bearerToken" in inputs)) return inputs;
  return {
    ...inputs,
    extraHeaders: { ...(inputs.extraHeaders ?? {}), ...extra },
  };
}

function resolverInputsInstance(inputs: RemoteResolverInputs | LocalResolverInputs | null): string {
  return inputs && "bearerToken" in inputs ? inputs.instance : "(local)";
}

/**
 * Pull the resolved run-config from the pinned instance when running an
 * agent by id with a remote integration context. Returns a zeroed
 * inheritance record when the call cannot or should not be made — the
 * caller treats every field as a no-op merge in that case.
 */
async function maybeFetchRunConfig(
  target: ReturnType<typeof parseRunTarget>,
  resolverInputs: SpacedRemoteResolverInputs | LocalResolverInputs | null,
  opts: RunCommandOptions,
): Promise<InheritedRunConfig> {
  const noInherit =
    opts.noInherit || target.kind !== "id" || !resolverInputs || !("bearerToken" in resolverInputs);
  if (noInherit) {
    return mergeRunConfig({
      inherited: null,
      flagModel: opts.model,
      envModel: process.env.APPSTRATE_MODEL_ID,
    });
  }

  // Narrowed by the noInherit short-circuit: target is "id" and
  // resolverInputs carries a bearerToken.
  const idTarget = target as Extract<typeof target, { kind: "id" }>;
  const remoteInputs = resolverInputs as SpacedRemoteResolverInputs;

  const payload = await fetchRunConfigPayload({
    instance: remoteInputs.instance,
    bearerToken: remoteInputs.bearerToken,
    spaceId: remoteInputs.spaceId,
    orgId: remoteInputs.orgId,
    scope: idTarget.scope,
    name: idTarget.name,
  });
  return mergeRunConfig({
    inherited: payload,
    flagModel: opts.model,
    envModel: process.env.APPSTRATE_MODEL_ID,
  });
}

type BundleSource =
  | { kind: "path"; path: string; label: string }
  | {
      kind: "bytes";
      bytes: Uint8Array;
      label: string;
      /** Originating package id when fetched by id from the registry. */
      packageId: string;
      /** Resolved version (from `X-Bundle-Version`) — concrete semver or `"draft"`. */
      version: string;
      /** Whether the fetched bundle came from draft state or a published release. */
      registryStage: "draft" | "published";
      /**
       * Version spec to resolve server-side, when the user named one that
       * needs resolving. The two reserved selectors (`draft`, `published`)
       * are carried by `registryStage` instead: `POST /api/runs/remote`
       * feeds `spec` to `resolveExportVersion`, which knows semver, ranges
       * and dist-tags — and neither keyword is a dist-tag.
       */
      spec: string | undefined;
      /** SRI digest (`sha256-…`) the server reported for the artifact. */
      integrity: string;
    };

async function resolveBundleSource(
  target: ReturnType<typeof parseRunTarget>,
  opts: RunCommandOptions,
  resolverInputs: SpacedRemoteResolverInputs | LocalResolverInputs | null,
): Promise<BundleSource> {
  if (target.kind === "path") {
    const abs = path.resolve(target.path);
    try {
      await fs.access(abs);
    } catch {
      throw new Error(`Bundle not found: ${abs}`);
    }
    return { kind: "path", path: abs, label: path.basename(abs) };
  }

  // id mode — needs remote integration context so we have a bearer + spaceId
  // to authenticate the bundle download against the pinned instance.
  if (!resolverInputs || !("bearerToken" in resolverInputs)) {
    throw new PackageSpecError(
      `Running an agent by id requires a logged-in profile or an API key`,
      `Run \`appstrate login\`, or set APPSTRATE_API_KEY + APPSTRATE_INSTANCE + APPSTRATE_SPACE_ID. To run a local file, prefix the path with ./`,
    );
  }

  const fetched = await fetchBundleForRun({
    instance: resolverInputs.instance,
    bearerToken: resolverInputs.bearerToken,
    spaceId: resolverInputs.spaceId,
    orgId: resolverInputs.orgId,
    packageId: target.packageId,
    spec: target.spec,
  });
  const label = `${target.packageId}${target.spec ? `@${target.spec}` : ""}`;
  if (!opts.json) {
    process.stderr.write(`→ fetched bundle ${label}\n`);
  }
  return {
    kind: "bytes",
    bytes: fetched.bytes,
    label,
    packageId: target.packageId,
    version: fetched.version,
    registryStage: fetched.stage,
    spec:
      target.spec === DRAFT_SELECTOR || target.spec === PUBLISHED_SELECTOR
        ? undefined
        : target.spec,
    integrity: fetched.integrity,
  };
}

// Re-exported for `apps/cli/test/run-resolver.test.ts`, which asserts against
// the error class the resolver builders throw.

/**
 * Test-only access to the resolver-input builder. Exercised by
 * `apps/cli/test/run-resolver-inputs.test.ts` under `XDG_CONFIG_HOME` +
 * FakeKeyring isolation so each credential-priority branch can be
 * asserted without spinning up a real profile / browser / instance.
 */
export async function _buildResolverInputsForTesting(
  mode: IntegrationMode,
  opts: RunCommandOptions,
): Promise<RemoteResolverInputs | LocalResolverInputs | null> {
  return buildResolverInputs(mode, opts);
}

/**
 * Test-only access to the report-session resolution. Exercised by
 * `apps/cli/test/run-report-source.test.ts` for the `--connection` rule on
 * every path that ends with no registered run.
 */
export function _resolveReportSessionForTesting(
  ...args: Parameters<typeof resolveReportSession>
): Promise<ReportSession | null> {
  return resolveReportSession(...args);
}

/**
 * Test-only access to the finalize tracker and the bounded safety-net finalize.
 * Exercised by `apps/cli/test/run-finalize-tracker.test.ts` to assert
 * the cancel-path safety net (detect runner cancellation immediately
 * rather than waiting for the heartbeat watchdog).
 */
export function _attachFinalizeTrackerForTesting(sink: HttpSink): () => Promise<void> | null {
  return attachFinalizeTracker(sink);
}

export function _finalizeWithinForTesting(
  sink: HttpSink,
  pending: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  return finalizeWithin(sink, pending, timeoutMs);
}

/** Pi loop knobs from the user's shell, strictly parsed: an invalid value throws. */
export function piLoopOptionsFromShell(env: Record<string, string | undefined>): PiLoopOptions {
  const { options, issues } = parsePiLoopEnv(env);
  if (issues.length > 0) throw new Error(`Invalid environment: ${issues.join("; ")}`);
  return options;
}
