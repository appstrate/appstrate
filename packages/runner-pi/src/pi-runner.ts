// SPDX-License-Identifier: Apache-2.0

/**
 * PiRunner — AFPS {@link Runner} implementation backed by the
 * {@link https://www.npmjs.com/package/@earendil-works/pi-coding-agent | Pi Coding Agent SDK}.
 *
 * Runs a bundle on any developer laptop / server with an LLM API key
 * (the `appstrate` CLI's local run); the {@link EventSink} decides where
 * its events go (an HMAC-signed HTTP sink POSTing to the platform, a
 * console / in-memory sink).
 *
 * Responsibilities:
 *   1. Subscribe to Pi SDK session events.
 *   2. Translate each Pi event into a canonical AFPS {@link RunEvent}
 *      and forward to the sink.
 *   3. Honour cancellation via the caller's `AbortSignal`.
 *   4. Finalise the sink with the reducer-produced {@link RunResult}.
 *
 * What this module intentionally DOES NOT do:
 *   - Build the system prompt. Callers provide it via
 *     {@link PiRunnerOptions.systemPrompt} (Appstrate passes its
 *     enriched platform prompt; minimal consumers can pass
 *     `renderTemplate(bundle.prompt, view)`).
 *   - Manage Docker / sandboxing. Those are orchestration concerns.
 *   - Persist memories / state. The sink is responsible.
 */

import {
  loadPiCodingAgentSdk,
  type ExtensionFactory,
  type Api,
  type KnownApi,
  type Model,
  type ModelRuntime,
  type PiSdkAgentSessionEvent,
  type Transport,
} from "./pi-sdk.ts";
import { routeModelRequests, type ModelRequestRoute } from "./model-requests.ts";
import { scheduleDeadlineNudges } from "./deadline-nudges.ts";
import {
  buildOutputExtension,
  buildPublishFileExtension,
  OUTPUT_TOOL_NAME,
  type FileUploader,
  type HarnessToolEvent,
} from "./harness-tools.ts";
import { piSkillsDir } from "./bundle-extensions.ts";
import type { WorkspacePort } from "./workspace-port.ts";
import { createPiSession } from "./pi-session.ts";
import { integrationOf } from "./tool-integration.ts";
import type { ToolIntegration } from "@appstrate/core/integration";
import { addRequestUsage } from "./pi-model.ts";
import { DEFAULT_CONTEXT_WINDOW } from "@appstrate/core/token-budget";
import type { ModelCost } from "@appstrate/core/module";
import type { ModelApiShape } from "@appstrate/core/sidecar-types";
import {
  anthropicThinkingBudgets,
  DEFAULT_MODEL_REASONING_LEVEL,
  type ModelReasoningLevel,
} from "@appstrate/core/model-generation";
import { deriveResponseReserveTokens } from "@appstrate/core/token-budget";
import { classifyModelError } from "@appstrate/core/model-error";
import type { RunEvent, ExecutionContext } from "@appstrate/afps-runtime/types";
import {
  buildError,
  buildMetric,
  buildProgress,
  buildToolResultProgress,
  buildToolStartProgress,
  buildTurnProgress,
  emptyRunResult,
  finalizeThrownFailure,
  foldEvent,
  truncateToolResult,
  zeroTokenUsage,
  type RunError,
  type RunOptions,
  type RunResult,
  type TerminalRunResult,
  type TokenUsage,
} from "@appstrate/afps-runtime/runner";
import { formatLogLine } from "@appstrate/core/log-line";

/**
 * Pi model configuration. Mirrors the Pi SDK's `Model<Api>` shape so
 * callers familiar with the Pi ecosystem get a drop-in fit; kept as its
 * own alias so we can evolve the runner contract without tracking every
 * Pi SDK type move.
 */
export type PiModelConfig = Model<Api>;

/**
 * The two levels Pi refuses to consider supported without an explicit
 * per-model mapping: `getSupportedThinkingLevels` (`pi-ai/models.js`) admits
 * `off`…`high` for any reasoning model but requires
 * `thinkingLevelMap[level] !== undefined` for these two, and
 * `AgentSession` clamps an unsupported request DOWN (`agent-session.js` →
 * `clampThinkingLevel`).
 */
const LEVELS_NEEDING_EXPLICIT_MAP = ["xhigh", "max"] as const;

function needsExplicitMap(
  level: ModelReasoningLevel,
): level is (typeof LEVELS_NEEDING_EXPLICIT_MAP)[number] {
  return (LEVELS_NEEDING_EXPLICIT_MAP as readonly string[]).includes(level);
}

/**
 * Keep a top-end thinking request intact instead of letting Pi silently
 * weaken it.
 *
 * Appstrate's catalog deliberately permits unknown capabilities so the
 * provider stays the final authority. Pi's default is the opposite for
 * {@link LEVELS_NEEDING_EXPLICIT_MAP}: absent a mapping it clamps down. A
 * pass-through entry (`xhigh → "xhigh"`, `max → "max"`) restores the platform's
 * intent — the request reaches the provider, which answers for itself.
 *
 * Two cases are left alone, both deliberate:
 *  - an explicit native mapping (`max → "high"`): the catalog already answered.
 *  - an explicit refusal (`max → null`): the catalog says the model cannot do
 *    it, so Pi's clamp is the correct outcome — forcing a pass-through here
 *    would override a fact the platform itself published.
 */
export function preserveRequestedThinkingLevel(
  model: PiModelConfig,
  level: PiRunnerOptions["thinkingLevel"],
): PiModelConfig {
  if (level === undefined || !needsExplicitMap(level) || !model.reasoning) return model;
  // `?? undefined`-free on purpose: `null` (explicit refusal) is NOT `undefined`
  // and must fall through to "leave the model alone".
  if (model.thinkingLevelMap?.[level] !== undefined) return model;
  return {
    ...model,
    thinkingLevelMap: { ...model.thinkingLevelMap, [level]: level },
  };
}

type PiThinkingBudgetLevel = Exclude<ModelReasoningLevel, "off" | "xhigh" | "max">;
type PiThinkingBudgets = Partial<Record<PiThinkingBudgetLevel, number>>;

function prepareAnthropicThinkingBudgets(
  model: PiModelConfig,
  level: ModelReasoningLevel,
): PiThinkingBudgets | undefined {
  if (model.api !== "anthropic-messages") return undefined;
  // The rule lives in core: the sidecar applies the identical one when it
  // re-originates an aliased run, whose container never reaches this branch.
  return anthropicThinkingBudgets(level);
}

/**
 * Pi 0.84 treats the Codex model base URL as the parent of `/responses`.
 * Appstrate's provider and sidecar contracts expose the parent of
 * `/codex/responses`, so retain that stable contract at our SDK boundary.
 */
function prepareProviderBaseUrl(model: PiModelConfig): PiModelConfig {
  if (model.api !== "openai-codex-responses") return model;
  const baseUrl = model.baseUrl.replace(/\/$/, "");
  if (baseUrl.endsWith("/codex")) return model;
  return { ...model, baseUrl: `${baseUrl}/codex` };
}

/**
 * Adapt a requested reasoning level to what Pi's session expects.
 *
 * Appstrate's portable vocabulary and Pi's `ThinkingLevel`
 * (`pi-agent-core`: `off | minimal | low | medium | high | xhigh | max`) are
 * the SAME seven values since Pi 0.84 — the level passes through unchanged.
 * Two adaptations remain, both about what Pi does with it afterwards:
 *
 *  - {@link preserveRequestedThinkingLevel} — stop Pi clamping a top-end
 *    request away for want of an explicit mapping.
 *  - {@link prepareAnthropicThinkingBudgets} — classic (non-adaptive)
 *    Anthropic requests need a request-scoped budget, because Pi's own table
 *    collapses `xhigh` AND `max` onto its `high` budget
 *    (`pi-ai/api/simple-options.js` → `clampReasoning`).
 *
 * Pass `max` through its own selector. Reusing the `xhigh` slot would overwrite the
 * model mapping that the adaptive Anthropic path reads in `mapThinkingLevelToEffort`.
 */
export function prepareRequestedThinkingLevel(
  model: PiModelConfig,
  level: ModelReasoningLevel,
): {
  model: PiModelConfig;
  thinkingLevel: ModelReasoningLevel;
  thinkingBudgets?: PiThinkingBudgets;
} {
  const preparedModel = prepareProviderBaseUrl(model);
  const thinkingBudgets = prepareAnthropicThinkingBudgets(preparedModel, level);
  return {
    model: preserveRequestedThinkingLevel(preparedModel, level),
    thinkingLevel: level,
    ...(thinkingBudgets ? { thinkingBudgets } : {}),
  };
}

export interface PiRunnerOptions {
  /** LLM model configuration passed to the Pi SDK. Required. */
  model: PiModelConfig;
  /** LLM API key. Registered on the session's model runtime under `model.provider`. */
  apiKey?: string;
  /**
   * No per-token rates for {@link model}; its zero rates are a placeholder the
   * Pi SDK's required `Model.cost` forced, so the runner omits cost entirely
   * rather than reporting a fabricated `0`. Token counts are unaffected.
   */
  unpriced?: boolean;
  /**
   * Agent's system prompt. This is the static instruction Pi SDK stores
   * on every session; in Appstrate it is the full enriched prompt built
   * by `buildPlatformSystemPrompt`. Minimal consumers can pass
   * `renderTemplate(bundle.prompt, buildPromptView(context))`.
   */
  systemPrompt: string;
  /**
   * Message to drive the first agent turn. Defaults to `systemPrompt`,
   * which matches Appstrate's historical behaviour (the Pi SDK seeds the
   * conversation with the full enriched prompt). External consumers may
   * prefer a distinct user-facing message (e.g. a specific instruction
   * derived from `context.input`).
   */
  startMessage?: string;
  /** Working directory for the Pi session. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Directory Pi SDK uses for per-session scratch. Defaults to `/tmp/pi-agent`. */
  agentDir?: string;
  /**
   * Tool extension factories to load into the Pi SDK session. AFPS does
   * not mandate where tools come from — in AFPS tools come from the MCP
   * servers of spawned integrations; callers map those to Pi
   * extension factories before constructing the runner. Default: empty
   * (no extensions).
   */
  extensionFactories?: ExtensionFactory[];
  /** Path where the credential store persists. Defaults to `/tmp/pi-auth/auth.json`. */
  authStoragePath?: string;
  /** Pi SDK thinking level. Defaults to `DEFAULT_MODEL_REASONING_LEVEL`. */
  thinkingLevel?: ModelReasoningLevel;
  /** Provider sampling temperature. Omitted to preserve provider/Pi defaults. */
  temperature?: number;
  /**
   * Preferred transport for providers that support multiple transports.
   * Providers that do not support this option ignore it. Defaults to `"auto"`.
   */
  transport?: Transport;
  /**
   * The agent's declared output schema (`output.schema`). When set, the runner
   * registers the `output` tool (validating `data` against this schema and
   * emitting `output.emitted` into the run's sink), and that tool's first
   * successful call ends the run: the runner aborts the Pi session instead of
   * paying one more LLM round-trip for a trailing text-only turn whose content
   * is never delivered (the platform's communication contract routes
   * everything through tools). The abort is recognised by the bridge and does
   * NOT count as a terminal failure. A run that ends without calling it gets
   * one corrective re-prompt. Omitted: no `output` tool, and the SDK's natural
   * stop.
   */
  outputSchema?: Record<string, unknown>;
  /**
   * Uploads a workspace file as a durable file of the run. When set, the
   * runner registers the `publish_file` tool around it, emitting
   * `file.published` into the run's sink. Omitted: no `publish_file` tool.
   * A loop with no workspace ({@link noWorkspace}) takes none: there is no
   * file to publish.
   */
  fileUploader?: FileUploader;
  /** Pi SDK retry on transient 429/5xx. Default `true`; off when an outer layer retries. */
  modelRetry?: boolean;
  /**
   * How each model request leaves a loop with no sidecar: its transport, and for a subscription
   * the credential of the moment and the stream bounds the sidecar would apply. Absent: the
   * session's key, as registered, over the global `fetch`.
   */
  modelRequests?: ModelRequestRoute;
  /** Pi SDK context compaction. Default `true`; see {@link derivePiCompactionSettings}. */
  modelCompaction?: boolean;
  /** {@link model}'s window is `DEFAULT_CONTEXT_WINDOW`, the launcher declared none: turns say so. */
  contextWindowAssumed?: true;
  /**
   * Per-tool-call byte cap on the event sink, applied to a call's arguments and
   * to its result. Default `DEFAULT_TOOL_RESULT_BYTE_LIMIT`.
   */
  toolResultByteLimit?: number;
  /**
   * The loop runs in a host process, not in a workspace of its own: no Pi built-in tool (read,
   * bash, edit, write, grep, find, ls), no skills directory, and credentials held in memory for
   * this session only, so nothing touches the host's file system on the model's behalf.
   * {@link cwd}, {@link agentDir} and {@link authStoragePath} are then unused: the session works
   * in {@link HOSTED_SESSION_CWD}, which Pi names in the system prompt, instead of the host's.
   */
  noWorkspace?: true;
  /**
   * The loop runs in a host process and its workspace is somewhere else (a sandbox), reached
   * through {@link WorkspacePort}: the session is set up as with {@link noWorkspace} (no Pi
   * built-in tool, no search tool, no skills directory, credentials in memory, the caller's
   * prompt alone), and its file and terminal tools are the sandbox integration's ordinary tools.
   * The run's files are placed through the port (`placeRunFiles`), and {@link fileUploader}
   * reads through it. `readToolName` is the tool that reads a workspace file (the sandbox's
   * read tool the agent selected), offered in the missing-`output` re-prompt; `null` when the
   * agent has none. Exclusive with {@link noWorkspace} and {@link cwd}.
   */
  workspace?: { port: WorkspacePort; readToolName: string | null };
}

/**
 * Working directory and agent home of a session that runs in a host process with no workspace
 * (an in-process run, a chat turn). Pi prints the working directory in the system prompt, so it is
 * a fixed neutral path, never the host's own (an API process's path names its machine and user).
 * Nothing is written there: such a session has no file tool, no skills directory and keeps its
 * credentials and session in memory.
 */
export const HOSTED_SESSION_CWD = "/tmp";
export const HOSTED_SESSION_AGENT_DIR = "/tmp/pi-hosted";

/**
 * Floor on `keepRecentTokens`. Below ~20k the agent loses meaningful
 * recent context (a few thousand tokens of recent tool calls + the last
 * user message) and starts replaying earlier turns. 20k is small enough
 * to fit even tiny context windows once `reserveTokens` is subtracted.
 */
const MIN_KEEP_RECENT_TOKENS = 20_000;
/** Fraction of the context window to keep verbatim after a compaction pass. */
const KEEP_RECENT_FRACTION = 0.1;

type EnabledCompaction = { enabled: true; reserveTokens: number; keepRecentTokens: number };
type ContextModel = { contextWindow?: number | null; maxTokens?: number | null };

/**
 * Derive Pi SDK compaction settings from a resolved model. Pure function
 * so the env-driven (`SYSTEM_PROVIDER_KEYS`) and DB-driven (`org_models`)
 * paths get identical compaction sizing for the same `(contextWindow,
 * maxTokens)` pair.
 *
 * | Knob               | Mapping                                | Why                                                                                                                                                                              |
 * |--------------------|----------------------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
 * | `reserveTokens`    | `deriveResponseReserveTokens(ctx, max)`| Response budget. Room kept for a reply and the summary trigger (`contextWindow - reserve`): honours a usable `max_tokens` up to an absolute 64k ceiling (pi-ai clamps the `max_tokens` it sends, so this is not an upstream-400 guard); 1M window / 384k max output → 64k. An impossible `max_tokens >= contextWindow` (corrupt catalog data) is clamped to a derived default instead of pinning the threshold at ≤0. |
 * | `keepRecentTokens` | `max(20000, 10% × contextWindow)`      | Preserves the ratio across model sizes: 20k on Claude 200k, ~100k on GPT-4.1 1M, ~200k on Gemini 2M. The floor stops small windows from over-compacting away recent context.    |
 *
 * `enabled: false` turns compaction off entirely — useful when stacking
 * external compaction middleware.
 *
 * Returns TWO members, and the split is load-bearing. `compaction` is exactly
 * the Pi SDK's `CompactionSettings` and is what gets handed to it. `contextWindow`
 * is OURS: the fallback-resolved number this session really runs against, which
 * {@link installSessionBridge} stamps on every turn breadcrumb as the denominator
 * of the run's context gauge (so it stays meaningful with compaction off).
 * Returning it here keeps the fallback in ONE place, so the number emitted
 * cannot drift from the number handed to the SDK.
 *
 * Nested rather than flat because the SDK declares no `contextWindow` and its
 * settings type is all-optional: a flat result assigns to `CompactionSettings`
 * with no error, so nothing would stop a call site from posting our key into a
 * third party's settings object. Under this shape that is `TS2559` at the call
 * site — the boundary is enforced by the compiler instead of by a convention.
 */
export function derivePiCompactionSettings(model: ContextModel): {
  compaction: EnabledCompaction;
  contextWindow: number;
};
export function derivePiCompactionSettings(
  model: ContextModel,
  options: { enabled?: boolean },
): { compaction: { enabled: false } | EnabledCompaction; contextWindow: number };
export function derivePiCompactionSettings(
  model: ContextModel,
  { enabled = true }: { enabled?: boolean } = {},
): { compaction: { enabled: false } | EnabledCompaction; contextWindow: number } {
  const contextWindow = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  if (!enabled) {
    return { compaction: { enabled: false }, contextWindow };
  }
  // Shared clamp (see `@appstrate/core/token-budget`): honours a usable
  // `maxTokens` up to RESERVE_CEILING_TOKENS, but treats an impossible `maxTokens >= contextWindow`
  // (corrupt catalog/override data) as unset and derives a sane reserve —
  // otherwise the compaction threshold `contextWindow - reserveTokens`
  // collapses to ≤0 and the agent compacts on every turn.
  const reserveTokens = deriveResponseReserveTokens(contextWindow, model.maxTokens);
  const keepRecentTokens = Math.max(
    MIN_KEEP_RECENT_TOKENS,
    Math.floor(contextWindow * KEEP_RECENT_FRACTION),
  );
  return { compaction: { enabled: true, reserveTokens, keepRecentTokens }, contextWindow };
}

/**
 * Two caps on the SAME provider failure string, because the timeout watchdog
 * puts it on two channels with very different budgets. Kept adjacent, and the
 * second derived from the first, so the relationship is structural rather than
 * two unexplained numbers a reader has to reconcile.
 *
 * A provider failure string is data we do not control: an HTML error page or a
 * JSON stack dump runs to hundreds of KiB, so both channels must be bounded.
 *
 * - `UPSTREAM_MESSAGE_MAX_CHARS` bounds the ARCHIVAL copy in
 *   `RunError.context` — the structured channel, documented as bounded ("sinks
 *   may truncate large payloads"), which lands in a `run_logs.data` jsonb.
 *   2000 chars is well past any real provider error.
 * - `UPSTREAM_SUMMARY_MAX_CHARS` bounds the HUMAN copy appended to
 *   `RunError.message` — a tenth of the archival budget, because that channel
 *   is ONE line of a log-viewer row and the `runs.error` text column, not an
 *   archive. The full-length copy always remains in `context.upstream.message`,
 *   so tightening this loses nothing.
 */
const UPSTREAM_MESSAGE_MAX_CHARS = 2000;
const UPSTREAM_SUMMARY_MAX_CHARS = UPSTREAM_MESSAGE_MAX_CHARS / 10;

/**
 * Collapse a provider failure string to ONE bounded line for the human
 * channel. The collapse is not cosmetic: the log viewer renders a row's
 * message with `whitespace-pre-wrap` (apps/web/src/components/log-viewer.tsx),
 * so an embedded newline becomes a real line break — a multi-line JSON error
 * body would turn one log row into forty — and the viewer's copy/export path
 * joins entries by line, which a multi-line message would desynchronise.
 * Collapsing runs of whitespace (not just newlines) also strips the indentation
 * of a pretty-printed JSON body, which is what makes 200 chars enough to carry
 * the meaningful part. Collapse BEFORE slicing so the cap counts visible
 * characters rather than indentation.
 */
function summarizeUpstreamMessage(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, UPSTREAM_SUMMARY_MAX_CHARS).trimEnd();
}

// Compile error if appstrate ever declares an apiShape Pi does not know.
type _ApiShapeSubsetOfPi = ModelApiShape extends KnownApi ? true : never;
const _assertApiShapeSubsetOfPi: _ApiShapeSubsetOfPi = true;
void _assertApiShapeSubsetOfPi;

export class PiRunner {
  readonly name = "pi-runner";

  protected readonly opts: PiRunnerOptions;

  constructor(opts: PiRunnerOptions) {
    if (opts.workspace && (opts.noWorkspace || opts.cwd !== undefined)) {
      throw new Error("PiRunner: `workspace` excludes `noWorkspace` and `cwd`");
    }
    if (opts.noWorkspace && opts.fileUploader) {
      throw new Error("PiRunner: a loop with no workspace has no file to publish");
    }
    this.opts = opts;
  }

  async run(options: RunOptions): Promise<void> {
    const { context, eventSink, signal } = options;
    signal?.throwIfAborted();

    const runId = context.runId;
    const output = emptyRunResult();

    const emit = async (event: RunEvent): Promise<void> => {
      foldEvent(output, event);
      await eventSink.handle(event);
    };

    // Wrap the sink so every internally-emitted event is both captured
    // (for the reducer) and forwarded to the caller's sink.
    const internalSink: InternalSink = { emit };

    // The bridge handle is captured via callback (not return value) so
    // it survives a mid-session throw — the catch branch still needs
    // `bridge.getUsage()` / `bridge.getCost()` to ship the partial
    // counters with the failure finalize, and a thrown executeSession
    // can never deliver a return value. A holder object dodges TS's
    // strict-flow narrowing of a `let` set across an async closure.
    const bridgeRef: { current: SessionBridgeHandle | null } = { current: null };
    const captureBridge = (handle: SessionBridgeHandle): void => {
      bridgeRef.current = handle;
    };

    const attachAccumulators = (result: RunResult): void => {
      // Authoritative usage + cost travel with the finalize POST so the
      // platform does not depend on the side-channel `appstrate.metric`
      // having been ingested first. The metric event is now purely a
      // live-UI signal whose POST may be aborted by `process.exit(0)`
      // after `run()` returns — finalize body covers persistence and
      // cost accounting on its own; usage is always stamped (zero if no session).
      const bridge = bridgeRef.current;
      result.usage = bridge?.getUsage() ?? { input_tokens: 0, output_tokens: 0 };
      if (bridge) result.cost = bridge.getCost();
    };

    // Hard timeout watchdog. An internal controller fires on EITHER the AFPS
    // `signal` (cancellation, forwarded below) OR this run's wall-clock budget,
    // measured from `runStart` (boot/cold-start already excluded — the platform
    // arms a longer safety net that folds it in). `executeSession` races the
    // prompt against THIS combined signal, but `finalizeThrownFailure` still
    // inspects the ORIGINAL `signal`: a real cancel (signal.aborted) takes the
    // abort-rethrow arm; a timeout (signal.aborted === false) finalizes a
    // first-class `timeout` terminal in the catch below. The combined signal
    // is also the bridge's `stopSignal`: the aborted turn either stop leaves
    // behind is no model failure.
    const runStart = Date.now();
    const timeoutSeconds = context.timeoutSeconds ?? 0;
    let timedOut = false;
    const runController = new AbortController();
    const forwardAbort = (): void => runController.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) runController.abort(signal.reason);
      else signal.addEventListener("abort", forwardAbort, { once: true });
    }
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutSeconds > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        runController.abort(new Error("pi-runner: run timeout watchdog"));
      }, timeoutSeconds * 1000);
    }
    const clearRunTimeout = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (signal) signal.removeEventListener("abort", forwardAbort);
    };

    try {
      await this.executeSession(context, internalSink, runController.signal, captureBridge);
    } catch (err) {
      clearRunTimeout();

      // Runner-enforced timeout: a first-class `timeout` terminal (explicit
      // status + `Run timed out after Ns` message + an execution-window
      // duration), distinct from the generic failure epilogue below. Gated on
      // `!signal.aborted` so a real cancellation racing the watchdog still
      // takes `finalizeThrownFailure`'s abort-rethrow arm.
      if (timedOut && !signal?.aborted) {
        const bridge = bridgeRef.current;
        await finalizeThrownFailure({
          output,
          err,
          signal,
          runId,
          now: Date.now,
          emit,
          settlePending: () => bridge?.settlePending() ?? Promise.resolve(),
          eventSink,
          usage: bridge?.getUsage() ?? { input_tokens: 0, output_tokens: 0 },
          terminalStatus: "timeout",
          buildError: () => {
            // The watchdog knows only that the budget ran out; the BRIDGE
            // knows why the run was making no headway. Ask it for the last
            // failed model turn so a run that spent its whole budget on
            // provider 503s stops finalizing as a bare `timeout` with no
            // cause the user can act on. Deliberately NOT `getTerminalError()`:
            // that is the verdict on the FINAL turn and returns undefined for
            // exactly the shape seen here — a run cut off mid-retry-loop,
            // whose last turn never settled into a terminal error.
            const upstream = bridge?.getLastUpstreamError();
            // The cause has to travel the HUMAN channel too, not just
            // `context`. `RunError.message` is the only field that reaches
            // both the `runs.error` text column and the log viewer without a
            // schema migration — `context` is durable (it rides the
            // `appstrate.error` event into `run_logs.data`) but nothing on
            // screen projects an unknown `data` key, so a cause carried only
            // there leaves the user reading a bare "timed out" exactly as
            // before. The existing sentence stays as the PREFIX, verbatim:
            // it is the run's own verdict and readers may match on it, so a
            // run with no upstream cause produces a byte-identical message.
            // The wording names the provider explicitly so a non-expert reads
            // "something upstream broke", not "my agent is buggy".
            const cause = upstream
              ? ` — the model provider returned an error during the run: ${summarizeUpstreamMessage(upstream.message)}`
              : "";
            return {
              // Unchanged on purpose: `timeout` is the documented stable
              // branch key sinks and webhooks match on. The cause is additive
              // supplementary data, never a new code.
              code: "timeout",
              message: `Run timed out after ${timeoutSeconds}s${cause}`,
              // Omitted ENTIRELY when no turn ever errored — an empty
              // `context` would read as "we looked upstream and it was fine",
              // which is not what "we never saw a failed turn" means. Keys
              // inside `context` are snake_case: this is data on the wire (it
              // rides the finalize body and the `appstrate.error` event into a
              // `run_logs.data` jsonb), not a TS-internal shape.
              ...(upstream
                ? {
                    context: {
                      error_category: classifyModelError({ message: upstream.message }).category,
                      upstream: {
                        stop_reason: upstream.stopReason,
                        message: upstream.message.slice(0, UPSTREAM_MESSAGE_MAX_CHARS),
                      },
                    },
                  }
                : {}),
            };
          },
          stamp: (result) => {
            if (bridge) result.cost = bridge.getCost();
            result.durationMs = Date.now() - runStart;
          },
        });
        return;
      }
      // Shared thrown-failure epilogue (abort-rethrow → emit appstrate.error →
      // best-effort settle → reduce → stamp status/usage/cost → finalize). Usage
      // + cost come from the session bridge when captured; a very early throw
      // stamps explicit zero usage. `settlePending` waits for the bridge's
      // fire-and-forget emits before finalize closes the sink; it emits nothing
      // new, so reducing before vs after it is equivalent.
      const bridge = bridgeRef.current;
      await finalizeThrownFailure({
        output,
        err,
        signal,
        runId,
        now: Date.now,
        emit,
        settlePending: () => bridge?.settlePending() ?? Promise.resolve(),
        eventSink,
        usage: bridge?.getUsage() ?? { input_tokens: 0, output_tokens: 0 },
        stamp: (result) => {
          if (bridge) result.cost = bridge.getCost();
        },
      });
      return;
    }
    // Session ran to completion — stand the timeout watchdog down.
    clearRunTimeout();

    // Authoritative terminal verdict, captured by the bridge while it
    // streamed `message_end` events. When the agent loop ended on an
    // errored/aborted FINAL assistant turn, this is the RunError to stamp;
    // a transient error mid-loop that the agent recovered from leaves a
    // clean final assistant turn → undefined → success. Read from the
    // bridge (not `session.state.messages`) so trailing non-assistant
    // entries — toolResults, compaction summaries appended after an
    // overflow error — cannot mask the real terminal turn. This
    // makes the runner the single source of truth for the run's outcome
    // instead of having the platform reconstruct it from the `run_logs`
    // adapter-error trail post-hoc (issue: run_fd977eb6).
    const terminalError = bridgeRef.current?.getTerminalError();
    const result: TerminalRunResult = {
      ...output,
      status: terminalError ? "failed" : "success",
      ...(terminalError ? { error: terminalError } : {}),
    };
    attachAccumulators(result);
    // Drain pending bridge fires BEFORE finalize. Finalize closes the
    // server-side sink via CAS — any POST in flight after that lands
    // gets a 410 and is silently dropped in the bridge's catch handler.
    if (bridgeRef.current) {
      await bridgeRef.current.settlePending();
    }
    await eventSink.finalize(result);
  }

  /**
   * Drive one Pi SDK session to completion. The terminal success/failure
   * verdict is NOT returned here — it is captured by the bridge as it
   * streams (`SessionBridgeHandle.getTerminalError`) and read by `run()`
   * after this resolves, so trailing non-assistant messages cannot mask
   * the final assistant turn's outcome. `signal` is aborted when a stop was
   * requested, by the caller (a cancel) or by the timeout watchdog: it stops
   * the session and is the bridge's {@link SessionBridgeOptions.stopSignal}.
   */
  protected async executeSession(
    context: ExecutionContext,
    internalSink: InternalSink,
    signal: AbortSignal | undefined,
    onBridgeReady?: (handle: SessionBridgeHandle) => void,
  ): Promise<void> {
    const { model, apiKey, systemPrompt, startMessage } = this.opts;
    // Session construction sits between "runtime ready" and the first model
    // call, where nothing else is measured. The marks below split it by step.
    const setupStart = performance.now();
    const setupTimings: Record<string, number> = {};
    let setupMark = setupStart;
    const markSetup = (step: string): void => {
      const now = performance.now();
      setupTimings[step] = Math.round(now - setupMark);
      setupMark = now;
    };
    // A loop whose workspace is elsewhere touches the host's file system no more than one
    // with no workspace at all: both run as a hosted session.
    const hosted = this.opts.noWorkspace === true || this.opts.workspace !== undefined;
    const cwd = hosted ? HOSTED_SESSION_CWD : (this.opts.cwd ?? process.cwd());
    const agentDir = hosted ? HOSTED_SESSION_AGENT_DIR : (this.opts.agentDir ?? "/tmp/pi-agent");
    const requestedThinkingLevel = this.opts.thinkingLevel ?? DEFAULT_MODEL_REASONING_LEVEL;
    const {
      model: sessionModel,
      thinkingLevel,
      thinkingBudgets,
    } = prepareRequestedThinkingLevel(model, requestedThinkingLevel);

    // Load the heavy Pi SDK value surface here (not at module top) so the
    // ~200ms `@earendil-works/pi-coding-agent` eval stays off the runtime's
    // pre-session boot path. ESM caches the module, so when the host has
    // already warmed it this await resolves instantly.
    const sdk = await loadPiCodingAgentSdk();

    if (!apiKey) {
      // No runtime key — the SDK will call the provider unauthenticated and
      // 401/retry silently (the platform's kickoff fail-fast should prevent
      // this, so reaching here means a run bypassed that guard). Surface a
      // line on the surprising path.
      process.stderr.write(
        formatLogLine(
          "warn",
          "[pi-runner] no API key for model — provider calls will be unauthenticated",
          { provider: model.provider },
        ),
      );
    }

    // ONE call, so the window stamped on every turn breadcrumb cannot drift
    // from the one that sized this session's compaction pass.
    const budget = derivePiCompactionSettings(model, {
      enabled: this.opts.modelCompaction ?? true,
    });

    // Harness tool events (`output`, `publish_file`) go into the run's sink
    // stamped here, like every event the bridge emits. A sink failure is logged,
    // not thrown: the event is already recorded for the reducer, which `run()`
    // reads at finalize. The tool awaits the write, so no harness emit is still
    // in flight when the session settles.
    const emitHarnessEvent = (event: HarnessToolEvent): Promise<void> =>
      internalSink
        .emit({ ...event, runId: context.runId, timestamp: Date.now() } as RunEvent)
        .catch((err: unknown) => {
          process.stderr.write(
            formatLogLine("warn", "[pi-runner] harness event not written to the sink", {
              type: event.type,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        });
    const { outputSchema, fileUploader } = this.opts;
    const outputRequired = outputSchema !== undefined;
    const harnessExtensions: ExtensionFactory[] = [
      ...(outputRequired ? [buildOutputExtension(outputSchema, emitHarnessEvent)] : []),
      ...(fileUploader ? [buildPublishFileExtension(fileUploader, emitHarnessEvent)] : []),
      ...(hosted ? [workspacelessPrompt(systemPrompt)] : []),
    ];
    const session = await createPiSession({
      sdk,
      cwd,
      agentDir,
      model: sessionModel,
      thinkingLevel,
      thinkingBudgets,
      systemPrompt,
      credentials: hosted
        ? "memory"
        : { authPath: this.opts.authStoragePath ?? "/tmp/pi-auth/auth.json" },
      ...(apiKey ? { apiKey } : {}),
      extensionFactories: [...(this.opts.extensionFactories ?? []), ...harnessExtensions],
      ...(this.opts.temperature !== undefined ? { temperature: this.opts.temperature } : {}),
      skillPaths: hosted ? [] : [piSkillsDir(cwd)],
      sessionManager: sdk.SessionManager.inMemory(),
      compaction: budget.compaction,
      transport: this.opts.transport ?? "auto",
      // Pi SDK's built-in retry (Retry-After honoring + jitter) covers
      // transient 429/5xx upstream — including OpenAI's mid-stream 5xx
      // `server_error`, which the Codex/Responses adapter surfaces as a
      // failed turn. 4 attempts (was 2) rides out the short upstream
      // blips that 2 retries occasionally exhausted, before the agent
      // loop has to self-recover. Opt-out: {@link PiRunnerOptions.modelRetry}.
      retry: this.opts.modelRetry === false ? { enabled: false } : { enabled: true, maxRetries: 4 },
      builtinTools: !hosted,
      ...(this.opts.modelRequests
        ? {
            onModelRuntime: (modelRuntime: ModelRuntime) =>
              routeModelRequests(modelRuntime, this.opts.modelRequests!),
          }
        : {}),
      step: async (step, work) => {
        const done = await work;
        if (step === "modelRuntime") markSetup("modelRuntimeMs");
        if (step === "resourceLoader") markSetup("resourceLoaderMs");
        return done;
      },
    });

    // The run's abort stops the session, not only the wait on it: `session.abort()` aborts the
    // signal of the model request and the tool call in flight, and ends the loop before another
    // turn or retry. Nothing else ends a session hosted in a long-lived process.
    let stopping: Promise<void> | undefined;
    const stopSession = (): void => {
      stopping ??= session.abort().catch(() => {});
    };
    /** Every prompt started on the session: an aborted run is released once they settle. */
    const prompts: Promise<unknown>[] = [];
    try {
      // Widen the tool set BEFORE the first prompt — see {@link enableSearchTools}
      // for why this placement is the cheap one. The search tools are built-ins.
      if (!hosted) enableSearchTools(session);

      const bridge = installSessionBridge(session, internalSink, context.runId, {
        outputRequired,
        contextWindow: budget.contextWindow,
        ...(this.opts.contextWindowAssumed ? { contextWindowAssumed: true as const } : {}),
        cost: sessionModel.cost,
        ...(this.opts.unpriced ? { unpriced: true } : {}),
        ...(this.opts.toolResultByteLimit !== undefined
          ? { toolResultByteLimit: this.opts.toolResultByteLimit }
          : {}),
        toolIntegration: (toolName) => integrationOf(session.getToolDefinition(toolName)),
        ...(signal ? { stopSignal: signal } : {}),
        // Abort the SDK loop as soon as `output` has settled the run
        // (delivered, or refused too often). `session.abort()` resolves once the agent
        // is idle; detached because the bridge callback is synchronous.
        onOutputSettled: () => {
          void session.abort().catch(() => {});
        },
      });
      // Hand the bridge to `run()` immediately so a throw from
      // `session.prompt()` further down does not lose the accumulator.
      onBridgeReady?.(bridge);

      if (signal?.aborted) stopSession();
      else signal?.addEventListener("abort", stopSession, { once: true });
      // `session.abort()` marks an ACTIVE run only, and `prompt()` awaits its preparation before
      // it starts one: an abort landing meanwhile stops nothing, and Pi then starts a run with a
      // fresh controller. That run is stopped as it starts, before its first request.
      session.subscribe((event) => {
        if ((event as { type?: unknown }).type === "agent_start" && signal?.aborted) {
          void session.abort().catch(() => {});
        }
      });

      const cancelled = (): unknown => signal?.reason ?? new Error("Run cancelled");
      const abortPromise = signal
        ? new Promise<never>((_resolve, reject) => {
            const onAbort = () => reject(cancelled());
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          })
        : null;
      // Raced by every prompt started below; one never started must not leave it unhandled.
      abortPromise?.catch(() => {});
      /**
       * Starts a prompt on a live signal only, and races it against the signal so the caller's
       * abort bubbles up at once.
       */
      const prompt = (text: string): Promise<unknown> => {
        if (signal?.aborted) return Promise.reject(cancelled());
        const started = session.prompt(text);
        prompts.push(started);
        return abortPromise ? Promise.race([started, abortPromise]) : started;
      };

      // Mid-run wall-clock steering. The agent has no clock: the budget is
      // stated once in the turn-1 system prompt and never again, so it over-explores
      // and the watchdog kills it at 100% with nothing delivered.
      //
      // Timing asymmetry, stated rather than left implicit: the watchdog in `run()`
      // counts from ITS `runStart`, while these checkpoints only start counting
      // here, after session construction (SDK eval, auth storage, resource loader,
      // MCP-backed extensions) — call that delta D. Each nudge therefore fires D
      // late and advertises D seconds more runway than the watchdog will actually
      // grant. Accepted, not ignored: D is bounded by session construction (sub-
      // second on a warm SDK, a couple of seconds cold) against budgets of minutes,
      // so the figure is honest at the granularity the agent plans in, and closing
      // the gap would mean threading `runStart` through a protected method that
      // exists to be overridden. Revisit if D ever becomes a visible share of a
      // real budget.
      const cancelDeadlineNudges = scheduleDeadlineNudges({
        timeoutSeconds: context.timeoutSeconds ?? 0,
        steer: (text) => session.steer(text),
        emit: (event) => internalSink.emit(event),
        runId: context.runId,
      });
      markSetup("createSessionMs");
      const sessionSetupMs = Math.round(performance.now() - setupStart);
      void internalSink
        .emit({
          type: "appstrate.progress",
          timestamp: Date.now(),
          runId: context.runId,
          message: `session ready in ${sessionSetupMs}ms`,
          data: { sessionSetupMs, ...setupTimings },
          level: "info",
        })
        .catch(() => {});
      try {
        await prompt(startMessage ?? systemPrompt);
      } finally {
        // Stand the nudges down the moment the loop settles — before the
        // missing-`output` re-prompt below, so a checkpoint firing during that
        // corrective turn cannot compete with it for the agent's attention.
        cancelDeadlineNudges();
      }

      // The agent loop settled on its own. When the agent owed a structured
      // `output` and never delivered one, this is the LAST moment its context
      // still exists — give it exactly one nudge before the platform's
      // finalize-time validation turns a fully-paid run into a failure.
      await maybeRepromptForOutput({
        session,
        bridge,
        outputRequired,
        sink: internalSink,
        runId: context.runId,
        signal,
        prompt,
        ...(this.opts.workspace ? { readTool: this.opts.workspace.readToolName } : {}),
      });

      // Pi SDK's auto-compaction recovery is fire-and-forget: an
      // `agent_end` event with overflow status triggers a background
      // `_runAutoCompaction(...)` that `session.prompt()` does NOT await.
      // Without this wait, a host can `process.exit(0)` before
      // the compaction LLM call has a chance to start, and the next run
      // turn re-encounters the same prompt-too-long 400. Polling
      // `isCompacting` here lets that recovery actually drain.
      await waitForCompactionToSettle(session, signal);
    } finally {
      signal?.removeEventListener("abort", stopSession);
      // The caller heard of the abort at once (the race above). The session is released once its
      // stop and its prompts settle — `dispose()` under a prompt still preparing would leave the
      // run it starts unwatched — within a bound, as a tool that ignores its signal never lets
      // the agent idle.
      if (signal?.aborted) {
        await settledWithin(
          Promise.allSettled([stopping, ...prompts]).then(() => {}),
          SESSION_STOP_GRACE_MS,
        );
      }
      session.dispose();
    }
  }
}

// ─── Missing-`output` re-prompt ────────────────────────────────────

/**
 * `run_logs` event name carried in the re-prompt breadcrumb's `data`, so
 * operators can measure output-contract drift
 * (`SELECT count(*) FROM run_logs WHERE data->>'event' = 'output_reprompt'`).
 */
const OUTPUT_REPROMPT_EVENT = "output_reprompt";

/**
 * The only tools the corrective turn may use.
 *
 * `output` is the point of the turn. The read tool (`read`, or the sandbox's
 * read tool for a workspace reached through a port) is there because the findings may
 * no longer be in context: this platform tells agents a deliverable belongs in
 * the run's `outputs/` directory (`@appstrate/core/run-and-wait-client`), and
 * Pi auto-compaction (on unless `MODEL_COMPACTION_ENABLED=false`, see
 * {@link derivePiCompactionSettings}) can summarise the detailed history away
 * before the loop settles — leaving a model whose report is on disk but not in
 * context to fabricate the required fields. Reading recovers work already done
 * and already paid for; it is not research.
 *
 * Everything else stays out: no `bash`, no `edit`/`write`, no
 * `publish_file`, no memory write, no integration tool.
 */
const outputRepromptTools = (readTool: string | null): string[] =>
  readTool === null ? [OUTPUT_TOOL_NAME] : [OUTPUT_TOOL_NAME, readTool];

/** Model-facing text for the corrective turn — must match {@link outputRepromptTools}. */
const outputRepromptInstruction = (readTool: string | null): string =>
  "You ended your turn without calling the `output` tool. This agent declares an " +
  "output schema, so the run cannot be delivered until `output` is called exactly " +
  "once with all required fields. Call `output` NOW, using only the work you have " +
  "already done in this session. " +
  (readTool === null
    ? "Do not call any other tool"
    : `You may use \`${readTool}\` to re-open files you wrote ` +
      "yourself (your `outputs/` directory) if their contents are no longer in " +
      "context; do not call any other tool") +
  ", do not research anything new, and do not reply with plain text.";

/**
 * `run_logs` event name carried in the compaction breadcrumb's `data`, so the
 * hidden cost of auto-compaction is queryable rather than inferred
 * (`SELECT count(*), sum((data->>'outputTokens')::int) FROM run_logs WHERE
 * data->>'event' = 'compaction'`). Mirrors the `output_reprompt` /
 * `deadline_nudge` discriminators.
 */
const COMPACTION_EVENT = "compaction";

/** Minimal Pi SDK session surface needed to issue the corrective turn. */
export interface PromptableSession {
  prompt(message: string): Promise<unknown>;
  /**
   * Tools the agent could actually call on its last turn — the same registry
   * lookup {@link PromptableSession.setActiveToolsByName} performs, so it is
   * the honest probe for what a narrowing would resolve.
   */
  getActiveToolNames(): string[];
  /**
   * Narrow the tool set for the next turn. SDK contract (`pi-coding-agent`
   * `core/agent-session.js:562-581`), stated once and relied on by every caller:
   *  - unresolvable names are **silently dropped**, no throw — a list that
   *    resolves to nothing yields a TOOL-LESS turn, so callers must probe with
   *    {@link PromptableSession.getActiveToolNames} rather than trust their own
   *    configuration.
   *  - it also rebuilds `agent.state.systemPrompt` from the resource loader:
   *    the agent's own instructions survive, only the tool section shrinks.
   *  - cost: rewriting both blocks invalidates the Anthropic prompt-cache
   *    prefix (prefix-based over tools → system → messages; breakpoints sit on
   *    the system block and the LAST tool definition — `pi-ai`
   *    `providers/anthropic.js:672,926`), so the next turn re-reads the whole
   *    session at full input price. Accepted: a fabricated or absent `output`
   *    fails the entire run.
   */
  setActiveToolsByName(toolNames: string[]): void;
}

/**
 * Issue AT MOST ONE corrective `output` turn when the agent loop settled
 * without ever calling the terminal `output` tool.
 *
 * Why here and not at finalize: the platform only discovers the missing
 * `output` when it validates the terminal `RunResult`
 * (`services/run-event-ingestion.ts`) — container gone, context destroyed, run
 * fully paid for. The runner is the only place where the session is still
 * alive; the platform-side validation is unchanged and becomes the safety net.
 *
 * Exactly one attempt, never a loop: a model that ignores an explicit
 * instruction to call `output` from work it has already done gets no second
 * hypothesis.
 *
 * The turn is narrowed to {@link outputRepromptTools} — the prompt's "no
 * other tool" clause is a request the model may ignore, the tool set is not.
 * Intentional behaviour change: everything that constant excludes becomes
 * uncallable for this turn.
 *
 * Only `output` is worth this extra turn: it is the ONLY tool whose omission
 * makes the platform fail an otherwise-successful run at finalize
 * (`services/run-event-ingestion.ts` — "Agent finished without calling the
 * required `output` tool").
 *
 * Guards (the first four decide the turn; the fifth only shapes the narrowing):
 *  1. the run owes an `output` (`outputRequired`: the agent declared an
 *     `output.schema`, so {@link PiRunner} registered the tool). Without it
 *     there is no output contract to enforce.
 *  2. `output` has not completed — a successful call means the run is
 *     already semantically done (and the SDK loop was aborted early).
 *  3. the run was not cancelled / timed out — `signal` is the runner's combined
 *     controller (user cancel + watchdog); a dead run is not resurrected.
 *  4. the last assistant turn is not a terminal failure — a session that ended
 *     on a provider error or abort cannot answer, so the round-trip would only
 *     add cost to an already-failed run.
 *  5. (narrowing only) request just the {@link outputRepromptTools} the
 *     registry resolves, per the silent-drop contract on
 *     {@link PromptableSession.setActiveToolsByName}: no `output` → no
 *     narrowing at all (unrestricted beats tool-less); no `read` → `output`
 *     alone.
 *
 * Emits a warn-level `appstrate.progress` breadcrumb carrying
 * `data.event = "output_reprompt"` BEFORE the retry — the channel every other
 * runner-side lifecycle signal uses (`runtime-ready.ts`), so drift is
 * measurable in `run_logs` without a second reporting path. Sink failures are
 * swallowed: losing the breadcrumb must never cost the run its turn.
 *
 * Exported for unit testing; the production caller is `PiRunner.executeSession`.
 *
 * @returns `true` when the corrective turn was issued, `false` when a guard
 *   declined it.
 * @internal
 */
export async function maybeRepromptForOutput(opts: {
  session: PromptableSession;
  bridge: SessionBridgeHandle;
  /** The agent declared an `output.schema`: the run owes one `output` call. */
  outputRequired: boolean;
  sink: InternalSink;
  runId: string;
  signal?: AbortSignal;
  /**
   * Starts the corrective prompt: the runner's, which refuses an aborted run and races the
   * prompt against its signal. `session.prompt` by default.
   */
  prompt?: (text: string) => Promise<unknown>;
  /** Clock override for tests. */
  now?: () => number;
  /** The tool that re-opens a workspace file: `read` by default, `null` for none. */
  readTool?: string | null;
}): Promise<boolean> {
  const { session, bridge, outputRequired, sink, runId, signal } = opts;
  const readTool = opts.readTool === undefined ? "read" : opts.readTool;
  if (!outputRequired) return false;
  if (bridge.outputCompleted) return false;
  if (signal?.aborted) return false;
  if (bridge.getTerminalError() !== undefined) return false;

  await sink
    .emit({
      type: "appstrate.progress",
      timestamp: (opts.now ?? Date.now)(),
      runId,
      message:
        "Agent finished without calling `output` — re-prompting once before the run is failed",
      data: { event: OUTPUT_REPROMPT_EVENT },
      level: "warn",
    })
    .catch(() => {});

  // Make the "call `output`, nothing else" contract mechanical — prompt text
  // alone left the whole tool surface live. Filtered through the registry
  // probe, never `outputRequired` (runner config, not SDK truth).
  const resolvable = new Set(session.getActiveToolNames());
  if (resolvable.has(OUTPUT_TOOL_NAME)) {
    session.setActiveToolsByName(
      outputRepromptTools(readTool).filter((name) => resolvable.has(name)),
    );
  }

  await (opts.prompt ?? ((text) => session.prompt(text)))(outputRepromptInstruction(readTool));
  return true;
}

// ─── Search-tool widening ──────────────────────────────────────────

/**
 * Read-only search tools the Pi SDK ships but does not activate.
 *
 * The SDK registry knows seven built-ins (`core/tools/index.js` →
 * `allToolNames = ["read","bash","edit","write","grep","find","ls"]`) but
 * `createAgentSession` activates only the first four (`core/sdk.js` →
 * `defaultActiveToolNames`). With no `grep`/`find`/`ls` on the surface the model
 * reaches for `bash` for every lookup: in one measured run, 101 of
 * 135 tool calls were `bash`, overwhelmingly `grep -rn …` and `sed -n 'A,Bp'`.
 * Each of those pays a shell round-trip and returns unstructured output the
 * model then has to parse.
 *
 * Exported so a test can assert the list rather than restate it.
 */
export const SEARCH_TOOL_NAMES = ["grep", "find", "ls"] as const;

/**
 * Minimal session surface needed to widen the active tool set. Structural (not
 * the SDK's `ToolInfo`) for the same reason {@link BridgeableSession} and
 * {@link PromptableSession} are: the runner's own session contracts stay
 * vendor-type-free, and `ToolInfo` is `Pick<ToolDefinition, "name" | …>` so a
 * real session satisfies this by construction.
 */
export interface ToolWideningSession {
  getActiveToolNames(): string[];
  /** Everything the SDK tool registry resolves — built-ins, extensions, MCP tools. */
  getAllTools(): Array<{ name: string }>;
  setActiveToolsByName(toolNames: string[]): void;
}

/**
 * Add {@link SEARCH_TOOL_NAMES} to the session's active tools, additively.
 *
 * NOT via `createAgentSession({ tools })`: that option is an ALLOWLIST
 * (`core/sdk.js` → `allowedToolNames`) applied to extension and custom tools
 * too, so passing the search-tool list there would silently strip every
 * Appstrate MCP / integration tool off the surface. `setActiveToolsByName` is
 * the additive door.
 *
 * Two consequences of the {@link PromptableSession.setActiveToolsByName}
 * contract shape this function:
 *  - it REPLACES the active set, so the currently-active names (where the
 *    extension / MCP / harness tools live) must be carried over verbatim. The
 *    post-condition is a superset, never a smaller surface.
 *  - unresolvable names are silently dropped, so each search tool is admitted
 *    only if the registry actually exposes it (`getAllTools()`). A registry
 *    without `find` yields `grep` + `ls` and no phantom name.
 *
 * Called BEFORE the first `session.prompt(...)`, where the rewrite is free: the
 * Anthropic prompt-cache prefix is built by the first request, so there is no
 * cached prefix yet to invalidate. This is the opposite situation to the
 * mid-session narrowing {@link PromptableSession.setActiveToolsByName} warns
 * about — do not read that cost note as applying here.
 *
 * Exported for unit testing; the production caller is `PiRunner.executeSession`.
 *
 * @internal
 */
export function enableSearchTools(session: ToolWideningSession): void {
  const registered = new Set(session.getAllTools().map((tool) => tool.name));
  const widened = new Set(session.getActiveToolNames());
  const activeCount = widened.size;
  for (const name of SEARCH_TOOL_NAMES) {
    if (registered.has(name)) widened.add(name);
  }
  if (widened.size === activeCount) return; // nothing to add — skip the system-prompt rebuild
  session.setActiveToolsByName([...widened]);
}

/**
 * Maximum time to wait for a fire-and-forget Pi SDK compaction pass
 * before falling through. Compaction is a single LLM call against the
 * summarisation model — 60 s covers a 200 k-token Anthropic round-trip
 * with a comfortable margin. Beyond this, the platform's outer run
 * timeout (#PLATFORM_RUN_LIMITS.timeout_ceiling_seconds, default 1800 s)
 * remains the authoritative ceiling.
 */
const COMPACTION_WAIT_TIMEOUT_MS = 60_000;
/** Poll cadence for {@link waitForCompactionToSettle}. */
const COMPACTION_POLL_INTERVAL_MS = 100;

/**
 * Pi appends a `<cwd>` section naming the session's working directory to every prompt, whatever
 * the caller's own prompt says; a session with no workspace has none to name. Replacing the whole
 * prompt of each turn (`before_agent_start`) is Pi's one way to leave it out: the caller's prompt
 * is then what the model reads, as no built-in tool, skill or context file adds a section to it.
 */
function workspacelessPrompt(systemPrompt: string): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", () => ({ systemPrompt }));
  };
}

/** How long a stopped session may take to go idle before it is released anyway. */
const SESSION_STOP_GRACE_MS = 10_000;

/** Waits for `pending`, at most `ms`; a session still busy past it is logged, not awaited. */
async function settledWithin(pending: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = await Promise.race([
    pending.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), ms);
    }),
  ]);
  clearTimeout(timer);
  if (late) {
    process.stderr.write(
      formatLogLine("warn", "[pi-runner] stopped session still busy — released anyway", {
        graceMs: ms,
      }),
    );
  }
}

/**
 * Drain Pi SDK's fire-and-forget compaction pass before the caller
 * returns. The SDK schedules `_runAutoCompaction` from `_handleAgentEvent`
 * — a queued promise nobody awaits — so `session.prompt()` resolves
 * the moment the agent loop yields, leaving compaction (if any) racing
 * the next `process.exit`. We poll `session.isCompacting` here with a
 * bounded timeout; the upstream run timeout remains the authoritative
 * ceiling beyond that.
 *
 * Exported for unit testing — production callers go through
 * `PiRunner.executeSession` which feeds the SDK session in directly.
 *
 * @internal
 */
export async function waitForCompactionToSettle(
  session: { isCompacting: boolean },
  signal?: AbortSignal,
  options: { timeoutMs?: number; pollIntervalMs?: number } = {},
): Promise<void> {
  if (!session.isCompacting) return;
  const timeoutMs = options.timeoutMs ?? COMPACTION_WAIT_TIMEOUT_MS;
  const pollMs = options.pollIntervalMs ?? COMPACTION_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  while (session.isCompacting) {
    if (signal?.aborted) return;
    if (Date.now() >= deadline) {
      // Only surface a line on the surprising path — happy-path
      // compactions resolve silently.
      process.stderr.write(
        formatLogLine("warn", "[pi-runner] compaction wait timed out", { timeoutMs }),
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// ─── Pi SDK → RunEvent bridge ──────────────────────────────────────

export interface InternalSink {
  emit(event: RunEvent): Promise<void>;
}

/**
 * Returned by {@link installSessionBridge}. The Pi SDK's `subscribe`
 * callback is synchronous and the bridge fires `sink.emit(...)` as
 * fire-and-forget — the handle exposes the running accumulators so the
 * caller can attach them to the terminal {@link RunResult}. These are
 * the authoritative copies the platform reads at finalize, decoupling
 * correctness from whether the side-channel `appstrate.metric` POST has
 * landed yet.
 */
export interface SessionBridgeHandle {
  /**
   * True once `output` ({@link SessionBridgeOptions.outputRequired})
   * has executed successfully — i.e. the run is semantically complete. Read-only
   * live view (a getter, not a snapshot copied at handle-creation time).
   *
   * `PiRunner.executeSession` reads it after the agent loop settles to decide
   * whether the agent still owes an `output` call
   * ({@link maybeRepromptForOutput}).
   */
  readonly outputCompleted: boolean;
  /** Snapshot of token usage accumulated across the session so far. */
  getUsage(): TokenUsage;
  /**
   * Snapshot of total LLM cost in USD accumulated so far, or `undefined` on an
   * {@link SessionBridgeOptions.unpriced} session (the total is placeholder zeros).
   */
  getCost(): number | undefined;
  /**
   * Wait until every fire-and-forget `sink.emit(event)` dispatched from
   * the Pi SDK subscribe callback has settled. The Pi SDK callback runs
   * synchronously and cannot be awaited, so the bridge dispatches each
   * sink write as a detached promise — `settlePending()` is the only
   * supported way to converge them. Callers MUST invoke this before
   * `sink.finalize()` because finalize closes the server-side sink, and
   * any POST still in flight after that lands on a closed sink (410)
   * and is silently dropped by the bridge's catch handler.
   */
  settlePending(): Promise<void>;
  /**
   * Terminal run verdict, derived from the LAST assistant turn the bridge
   * observed. Returns a {@link RunError} when that turn ended with
   * `stopReason` `"error"` or `"aborted"`; `undefined` otherwise (clean
   * stop, or a transient error the agent recovered from before a later
   * clean turn). Tracked from the `message_end` event stream — NOT read
   * from `session.state.messages` — so trailing non-assistant entries
   * (toolResults, compaction summaries appended after an overflow error)
   * cannot mask the real terminal turn. `run()` reads this to stamp
   * `RunResult.status`.
   */
  getTerminalError(): RunError | undefined;
  /**
   * The last assistant turn that FAILED at ANY point in the run — not
   * necessarily the final one — or `undefined` if none ever did.
   *
   * Deliberately distinct from {@link getTerminalError}, and the two answer
   * different questions. That one is the terminal VERDICT on the FINAL turn:
   * an errored turn the agent later recovered from is invisible to it, and
   * must be, because the run went on to succeed. This one survives that
   * recovery. It exists for the paths that cut the run off BEFORE it can
   * settle into a verdict — the wall-clock watchdog above all, where the loop
   * may have burnt the whole budget retrying provider 503s and the turn it
   * happened to be mid-way through says nothing at all. Without it such a run
   * finalizes as a bare `timeout` carrying zero cause.
   */
  getLastUpstreamError(): { stopReason: string; message: string } | undefined;
}

/**
 * Minimal Pi SDK session surface consumed by the bridge. Narrowed to
 * `subscribe` + a read-only view of `state.messages` so tests can pass
 * a hand-rolled fake without reimplementing the full Pi SDK session.
 */
export interface BridgeableSession {
  subscribe(cb: (event: unknown) => void): void;
  state: { messages: unknown[] };
}

/**
 * Subscribe to a Pi SDK session and translate each event into a
 * canonical AFPS {@link RunEvent} emitted on the internal sink.
 *
 * Mapping:
 *   - `message_start`  (assistant_message)     → (turn-start clock only, no event)
 *   - `message_end`    (assistant_message)     → `appstrate.progress`
 *   - `message_end`    (turn usage deltas)     → `appstrate.progress` + data { event: "turn", … }
 *   - `message_end`    (stopReason=error)      → `appstrate.error`
 *   - `tool_execution_start`                   → `appstrate.progress` + data { tool, args, integration? }
 *   - `tool_execution_end`                     → `appstrate.progress` + data { tool, result, isError, durationMs?, integration? }
 *   - `compaction_end` (summarisation usage)   → `appstrate.progress` + data { event: "compaction", … } + `appstrate.metric`
 *   - `agent_end` (last turn usage aggregate)  → `appstrate.metric`
 *
 * The bridge deliberately does NOT forward `message_update` / `text_delta`
 * streaming chunks. A 1000-token assistant reply would otherwise produce
 * ~1000 signed HTTP POSTs + `run_logs` rows + frontend aggregation work,
 * all describing content that's already delivered whole at `message_end`.
 * Runs here are autonomous (fire-and-forget) so token-level live feedback
 * is speculative UX; the message-level granularity suffices.
 *
 * Structured canonical events (output.emitted, file.published) are produced
 * by the harness tool extensions, which call an EventSink directly — this bridge handles only the Pi SDK
 * framing, not payload emission.
 */
interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}

interface PiTextContent {
  type: "text";
  text?: string;
}
interface PiAssistantMessage {
  role: "assistant";
  usage?: PiUsage;
  stopReason?: string;
  errorMessage?: string;
  content?: Array<PiTextContent | { type: string }>;
}
interface PiMessageStartEvent {
  type: "message_start";
  /**
   * The message the SDK is about to stream. `role` discriminates the
   * assistant's own turn from the user / toolResult messages the agent loop
   * also frames with `message_start` (verified in
   * `@earendil-works/pi-agent-core/dist/agent-loop.js`).
   */
  message?: { role?: string };
}
interface PiToolExecutionStartEvent {
  type: "tool_execution_start";
  toolName?: string;
  toolCallId?: string;
  args?: unknown;
}
/**
 * Auto-compaction settled. Its `usage` is the summarisation LLM call — real
 * spend the run must account for, and the only paid call in a LINEAR Pi
 * session that never appears as an assistant `message_end`: it is written to a
 * dedicated `compaction` session entry instead (`agent-session.js` →
 * `appendCompaction`). Pi's own `getSessionStats()` counts one sibling,
 * `branch_summary`, which no Appstrate path can produce — branch
 * summarisation runs only on an explicit tree/branch operation, and both the
 * runner and the chat drive a single linear session.
 */
interface PiCompactionResult {
  /** Optional on the vendor too: an extension-supplied summary may report none. */
  usage?: PiUsage;
  tokensBefore: number;
  estimatedTokensAfter?: number;
}
interface PiCompactionEndEvent {
  type: "compaction_end";
  reason: string;
  aborted: boolean;
  /** Key always present; `undefined` when the pass was aborted or failed. */
  result: PiCompactionResult | undefined;
}
/**
 * Compile-time pin: Pi's own `compaction_end` variant must still satisfy
 * everything {@link installSessionBridge} reads off it. The bridge subscribes
 * with an untyped callback (the SDK value graph stays behind
 * `loadPiCodingAgentSdk()`), so nothing else would catch a renamed field —
 * and a miss here is silent under-accounting, not a crash. Type-only, erased
 * at runtime. Same idiom as `_assertApiShapeSubsetOfPi` above.
 *
 * TWO assertions, because assignability alone is not enough. A structural
 * check only bites on REQUIRED members: a vendor object that dropped or
 * renamed an OPTIONAL field still satisfies a view that declares it optional.
 * `usage` — the whole reason this event is handled — is optional on both
 * sides, so its key is pinned by name separately.
 */
type VendorCompactionEnd = Extract<PiSdkAgentSessionEvent, { type: "compaction_end" }>;
type VendorCompactionResult = NonNullable<VendorCompactionEnd["result"]>;

type Conforms<Vendor, Ours> = [Vendor] extends [Ours]
  ? true
  : { error: "Pi's compaction_end no longer fits the bridge's view"; vendor: Vendor; ours: Ours };

type HasKey<T, K extends string> = K extends keyof T
  ? true
  : { error: "Pi's CompactionResult no longer carries this field"; missing: K; vendor: T };

type _CompactionEndConforms = Conforms<VendorCompactionEnd, PiCompactionEndEvent> &
  HasKey<VendorCompactionResult, "usage"> &
  HasKey<VendorCompactionResult, "estimatedTokensAfter">;

const _assertCompactionEndConforms: _CompactionEndConforms = true;
void _assertCompactionEndConforms;

interface PiToolExecutionEndEvent {
  type: "tool_execution_end";
  toolName?: string;
  toolCallId?: string;
  result?: unknown;
  isError?: boolean;
}
type PiSubscribedEvent = { type: string } & Record<string, unknown>;

// Tool-result truncation (byte-aware) lives in `@appstrate/afps-runtime/runner` (imported above for the bridge's
// own use). Re-exported here for this package's existing test imports + public
// surface.
export { truncateToolResult };

/**
 * True when a settled assistant turn's `stopReason` represents a terminal
 * failure — `"error"` (provider/stream failure, incl. overflow, which the
 * SDK surfaces as a stopReason="error" turn) or `"aborted"`. An aborted turn
 * is a failure unless the run asked for the stop ({@link isRequestedStopAbort}):
 * a cancel or the timeout watchdog interrupting a tool call ends the loop
 * with an aborted turn whose `message_end` reaches the bridge before `run()`
 * rethrows the abort or finalizes the timeout.
 * Shared by the live `appstrate.error` emit and `getTerminalError()` so the
 * `run_logs` visibility row always matches the stamped terminal verdict.
 */
function isTerminalErrorStop(stopReason: string | undefined): boolean {
  return stopReason === "error" || stopReason === "aborted";
}

/**
 * Human-facing message for a terminal-error turn: the SDK's `errorMessage`
 * when present, else a generic fallback. Both stop reasons carry an
 * `errorMessage` by SDK contract; the fallback guards the rare empty case.
 */
function terminalErrorMessage(errorMessage: string | undefined): string {
  return typeof errorMessage === "string" && errorMessage.length > 0
    ? errorMessage
    : "The agent's final model turn ended in an error";
}

/**
 * Some provider adapters normalize an AbortError into stopReason "error"
 * instead of "aborted". Keep this deliberately narrow: it is only consulted
 * once the run asked for the stop ({@link isRequestedStopAbort}).
 */
function isProviderNormalizedAbort(errorMessage: string | undefined): boolean {
  if (typeof errorMessage !== "string") return false;
  const trimmed = errorMessage.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 46) end -= 1;
  const normalized = trimmed.slice(0, end).toLowerCase();
  return normalized === "the operation was aborted" || normalized === "this operation was aborted";
}

/**
 * True when a terminal `aborted` (or provider-normalized abort) turn is a
 * stop the run asked for rather than a provider failure. `stopRequested`:
 * `output` succeeded or ran out of attempts and the runner aborted the SDK
 * loop to stop paying for turns nobody will read, or a stop was requested by
 * the caller (a cancel) or by the timeout watchdog. A turn that ended in a
 * real `"error"` stays a failure either way, and an error latched before the
 * stop stays latched. All three readers — the live
 * `appstrate.error` emit, `getTerminalError()` and the sticky upstream recorder
 * — apply this one definition: they must agree on what is NOT a failure.
 */
function isRequestedStopAbort(
  stopReason: string | undefined,
  errorMessage: string | undefined,
  stopRequested: boolean,
): boolean {
  return stopRequested && (stopReason === "aborted" || isProviderNormalizedAbort(errorMessage));
}

/**
 * How many calls `output` may refuse before the run is failed. A refusal
 * invites a retry, which never ends for a payload the model cannot fix (an
 * output schema no value satisfies).
 */
export const MAX_OUTPUT_REJECTIONS = 5;

interface SessionBridgeOptions {
  /**
   * The run owes an `output` call ({@link PiRunnerOptions.outputSchema} is
   * set): the first successful `output` `tool_execution_end` marks the run as
   * complete.
   */
  outputRequired?: boolean;
  /**
   * Invoked once, synchronously, when `output` settles the run: its
   * first success, or {@link MAX_OUTPUT_REJECTIONS} refusals (the run
   * then fails). The runner uses this to abort the SDK loop.
   */
  onOutputSettled?: () => void;
  /**
   * Context window (tokens) the session actually runs against, straight off
   * {@link derivePiCompactionSettings}, stamped on every turn breadcrumb so the
   * gauge's denominator travels with its numerator. Omit it when it is not
   * knowable — a caller that installs the bridge without an SDK session behind
   * it.
   */
  contextWindow?: number;
  /** {@link contextWindow} is the fallback, not a window the model declared. */
  contextWindowAssumed?: true;
  /** No rates back this session's model — see {@link PiRunnerOptions.unpriced}. */
  unpriced?: boolean;
  /** The session model's rate card: its tiers band the cumulative usage. */
  cost?: ModelCost;
  /** See {@link PiRunnerOptions.toolResultByteLimit}. */
  toolResultByteLimit?: number;
  /** Stamped as `integration` on both events of the tool `toolName`. */
  toolIntegration?: (toolName: string) => ToolIntegration | undefined;
  /**
   * Aborted when a stop was requested, by the caller (a cancel) or by the
   * timeout watchdog. An aborted turn that follows is that stop, not a model
   * failure ({@link isRequestedStopAbort}).
   */
  stopSignal?: AbortSignal;
}

export function installSessionBridge(
  session: BridgeableSession,
  sink: InternalSink,
  runId: string,
  options: SessionBridgeOptions = {},
): SessionBridgeHandle {
  const outputRequired = options.outputRequired === true;
  // Set once `output` has executed successfully.
  // From that point the run is semantically complete: the early-stop abort
  // the runner fires may surface as a trailing `stopReason: "aborted"`
  // assistant turn, which must NOT be read as a terminal failure. Exposed
  // read-only on the handle so `executeSession` can tell "the agent still
  // owes an `output`" from "the run already delivered".
  let outputCompleted = false;
  let outputRejections = 0;
  let outputExhausted: RunError | undefined;
  const outputSettled = (): boolean => outputCompleted || outputExhausted !== undefined;
  /** The run asked for the loop to stop: see {@link isRequestedStopAbort}. */
  const stopRequested = (): boolean => outputSettled() || options.stopSignal?.aborted === true;
  // Token usage accumulator across every paid call of the session (shared
  // zero-shape) — assistant turns AND compaction passes.
  let totalUsage: TokenUsage = zeroTokenUsage();
  let totalCost = 0;
  // Single place the unpriced decision is applied: every emit path reads through
  // this, so none can leak the placeholder zero. `undefined` omits the field.
  const reportedCost = (): number | undefined => (options.unpriced ? undefined : totalCost);

  /**
   * Fold one Pi `Usage` into the run totals (tier band included) and report its
   * deltas. `cost` is Pi's own (`calculateCost` against the model's rates) — never recomputed.
   */
  const accumulateUsage = (usage: PiUsage): { inputDelta: number; outputDelta: number } => {
    totalUsage = addRequestUsage(totalUsage, usage, options.cost);
    totalCost += usage.cost?.total ?? 0;
    return { inputDelta: usage.input ?? 0, outputDelta: usage.output ?? 0 };
  };

  // Terminal verdict tracking. Updated on every assistant `message_end`,
  // so after the loop settles these hold the LAST assistant turn's outcome
  // — robust against trailing non-assistant messages (toolResults,
  // compaction summaries) that `session.state.messages.at(-1)` would
  // surface instead. Read via `getTerminalError()`.
  let lastAssistantStopReason: string | undefined;
  let lastAssistantErrorMessage: string | undefined;

  // Last FAILED assistant turn — kept separate from the two fields above on
  // purpose, not folded into them. Those are overwritten on every
  // `message_end`, so a single clean turn after an errored one erases the
  // cause; that is correct for the terminal verdict (the agent recovered, the
  // run succeeded) and exactly wrong for a run the watchdog cuts short, where
  // the errored turns ARE the story. These two are written only on a terminal
  // error stop and never cleared, so `getLastUpstreamError()` can still name
  // the provider failure after any number of intervening clean turns.
  let lastUpstreamStopReason: string | undefined;
  let lastUpstreamErrorMessage: string | undefined;

  // Pending fire-and-forget emits. `fire()` dispatches each sink.emit
  // call without awaiting (the Pi SDK callback is synchronous), and
  // pushes the resulting promise here so `settlePending()` can await
  // them as a group before the runner reaches finalize. The Set is
  // self-pruning: each promise removes itself on settle.
  const pendingFires = new Set<Promise<void>>();

  // Start timestamps of in-flight tool calls, keyed by the SDK's `toolCallId`,
  // so the result event can carry `durationMs` instead of making every operator
  // self-join the start row to the result row. Bounded by concurrency, not by
  // run length: each entry is deleted the moment its result lands. Keyed on
  // `toolCallId` ONLY — a tool-name fallback would cross-attribute a parallel
  // batch of two `bash` calls, which is worse than no timing at all.
  const toolCallStarts = new Map<string, number>();
  const integrationOfTool = (toolName: string | undefined): ToolIntegration | undefined =>
    toolName === undefined ? undefined : options.toolIntegration?.(toolName);

  // Per-turn context-growth tracking. `settledTurnIndex` counts every settled
  // assistant turn (1-based), so a gap in the emitted breadcrumbs is itself
  // readable as "that turn reported no usage". `assistantTurnStartedAt` is the
  // `message_start` timestamp of the turn currently streaming — consumed and
  // cleared at `message_end` so a turn whose start we never saw cannot inherit
  // the previous turn's clock.
  let settledTurnIndex = 0;
  let assistantTurnStartedAt: number | undefined;

  // Fire-and-forget emit. Rejections are swallowed so a transient sink
  // failure never propagates as an unhandled rejection out of the
  // synchronous Pi SDK callback. Authoritative data still reaches the
  // platform via `getUsage` / `getCost` on the finalize body.
  const fire = (event: RunEvent): void => {
    const promise: Promise<void> = sink
      .emit(event)
      .catch(() => {})
      .finally(() => {
        pendingFires.delete(promise);
      });
    pendingFires.add(promise);
  };

  session.subscribe((rawEvent) => {
    const event = rawEvent as PiSubscribedEvent;
    switch (event.type) {
      case "message_start": {
        // Pure bookkeeping — emits nothing. The SDK frames user and toolResult
        // messages with `message_start` too, so `role` is the discriminator;
        // without it the "turn latency" would start ticking at the previous
        // tool result rather than at the model call.
        const e = event as PiMessageStartEvent;
        if (e.message?.role === "assistant") assistantTurnStartedAt = Date.now();
        break;
      }

      case "message_end": {
        const entries = session.state.messages;
        if (!entries.length) break;
        const last = entries[entries.length - 1] as PiAssistantMessage | undefined;
        if (last?.role !== "assistant") break;

        const turnIndex = ++settledTurnIndex;
        const latencyMs =
          assistantTurnStartedAt !== undefined ? Date.now() - assistantTurnStartedAt : undefined;
        assistantTurnStartedAt = undefined;

        // Record this assistant turn's terminal outcome. Overwritten each
        // turn → ends as the FINAL assistant turn's stopReason once the
        // loop settles (mirrors the SDK's own `_lastAssistantMessage`).
        lastAssistantStopReason = last.stopReason;
        lastAssistantErrorMessage = last.errorMessage;

        // Sticky record of the last FAILED turn (see the declaration). Gated
        // on `isTerminalErrorStop` — the same predicate the live
        // `appstrate.error` emit and `getTerminalError()` use — so a clean
        // turn leaves it standing instead of blanking it.
        // Also skips an abort the run asked for (the runner's early stop, a
        // cancel, the watchdog), mirroring `getTerminalError()`: that turn is no provider
        // failure, and latching
        // it would make a watchdog firing afterwards (`output` ran, then
        // the output re-prompt hung) blame a provider that never failed. The
        // suppression is applied HERE, at latch time, not at read time: a
        // benign abort must not be recorded, but neither may it ERASE a real
        // 503 latched earlier in the run — which a read-time guard would do.
        if (
          isTerminalErrorStop(last.stopReason) &&
          !isRequestedStopAbort(last.stopReason, last.errorMessage, stopRequested())
        ) {
          lastUpstreamStopReason = last.stopReason;
          lastUpstreamErrorMessage = last.errorMessage;
        }

        // Accumulate this turn's token usage into the run totals.
        const u = last.usage;
        if (u) {
          const { inputDelta, outputDelta } = accumulateUsage(u);

          // Mid-run cumulative snapshot — fires after every assistant
          // turn so the platform can stream live cost to the UI. The
          // server upserts on the partial unique index with monotonic
          // semantics (latest cost wins), so a later `agent_end` emit
          // with the same totals is a no-op rather than a duplicate.
          // Skip the snapshot when the turn produced zero new tokens
          // (e.g. an empty-usage object or a tool-only step) — the
          // payload would be identical to the previous one and waste
          // a NOTIFY round-trip.
          if (inputDelta > 0 || outputDelta > 0) {
            fire(buildMetric({ runId, timestamp: Date.now() }, { ...totalUsage }, reportedCost()));

            // Per-turn context-growth breadcrumb. Shares the metric's gate on
            // purpose — a turn the SDK reported with no counters has nothing to
            // plot, and two independently-drifting gates would make the
            // breadcrumb trail disagree with the cost curve. Unlike the metric
            // above (cumulative, and written to no `run_logs` row) this carries
            // the turn's OWN deltas and IS persisted, which is the only way an
            // author can see WHERE a run started re-reading 96k tokens a turn.
            // Deliberately ONE row per settled turn — never per chunk: the
            // bridge already refuses to forward `message_update` for exactly
            // that reason (~108 rows on a heavy run, against ~135 tool rows).
            fire(
              buildTurnProgress(
                { runId, timestamp: Date.now() },
                {
                  index: turnIndex,
                  ...(latencyMs !== undefined ? { latencyMs } : {}),
                  inputTokens: inputDelta,
                  outputTokens: outputDelta,
                  cacheReadTokens: u.cacheRead ?? 0,
                  cacheWriteTokens: u.cacheWrite ?? 0,
                  ...(options.contextWindow !== undefined
                    ? { contextWindow: options.contextWindow }
                    : {}),
                  ...(options.contextWindowAssumed ? { contextWindowAssumed: true } : {}),
                },
              ),
            );
          }
        }

        // SDK error (e.g. LLM API unreachable, auth failures) or a
        // provider-side abort. Mirror `getTerminalError()`'s verdict so a
        // terminal `aborted` turn — or an `error` turn the SDK left without
        // an `errorMessage` — still lands a `run_logs` row, not just a
        // bare `runs.error`. A transient error turn the agent later
        // recovers from also logs here (harmless — the trail does not
        // drive status).
        // Suppress the verdict for an abort the run asked for: the one the
        // runner raced itself after `output` settled, or the one a cancel or the watchdog
        // left behind (mirrored in `getTerminalError()` so log trail and
        // stamped status stay consistent).
        if (
          isTerminalErrorStop(last.stopReason) &&
          !isRequestedStopAbort(last.stopReason, last.errorMessage, stopRequested())
        ) {
          // The classification rides the event's `data`, which the platform
          // writes to `run_logs.data` (jsonb) — the same route the watchdog's
          // `upstream` block takes, and the ONLY one that reaches durable
          // storage: the finalize body's `RunError` is parsed by a closed
          // schema and persisted by its `message` alone. Keys are snake_case
          // because this is data on the wire.
          const errorMessage = terminalErrorMessage(last.errorMessage);
          const classified = classifyModelError({ message: errorMessage });
          fire({
            ...buildError({ runId, timestamp: Date.now() }, errorMessage),
            data: {
              error_category: classified.category,
              error_retryable: classified.retryable,
              ...(classified.reason ? { error_reason: classified.reason } : {}),
            },
          });
        }

        // Full assistant text (for progress display)
        const content = last.content;
        if (Array.isArray(content)) {
          const text = content
            .filter((c): c is PiTextContent => c.type === "text")
            .map((c) => c.text || "")
            .join("\n");
          if (text) {
            fire(buildProgress({ runId, timestamp: Date.now() }, text));
          }
        }
        break;
      }

      // Auto-compaction is a real LLM call the run pays for, and the only one
      // that never surfaces as an assistant `message_end` — Pi appends it to a
      // dedicated `compaction` session entry (which is why its own
      // `getSessionStats()` counts it and a message-only accumulator does
      // not). Without this the tokens are invisible to `RunResult.usage` /
      // `.cost`, and on a run with no llm-proxy rows to fall back on they
      // are missing from `runs.cost` outright.
      case "compaction_end": {
        const e = event as unknown as PiCompactionEndEvent;
        const usage = e.result?.usage;
        // An aborted or failed pass carries no `result`: nothing was billed.
        if (!usage) break;
        accumulateUsage(usage);

        // Breadcrumb BEFORE the metric: a reader scanning `run_logs` sees the
        // cause next to the cost step it explains — the alternative is a cost
        // curve that jumps for no visible reason, since compaction produces no
        // turn row of its own.
        const before = e.result?.tokensBefore;
        const after = e.result?.estimatedTokensAfter;
        fire({
          type: "appstrate.progress",
          timestamp: Date.now(),
          runId,
          message:
            before !== undefined && after !== undefined
              ? `Context summarized — ${before} → ${after} tokens`
              : "Context summarized",
          data: {
            event: COMPACTION_EVENT,
            ...(e.reason !== undefined ? { reason: e.reason } : {}),
            ...(before !== undefined ? { tokensBefore: before } : {}),
            ...(after !== undefined ? { estimatedTokensAfter: after } : {}),
            inputTokens: usage.input ?? 0,
            outputTokens: usage.output ?? 0,
          },
        });
        fire(buildMetric({ runId, timestamp: Date.now() }, { ...totalUsage }, reportedCost()));
        break;
      }

      case "tool_execution_start": {
        const e = event as PiToolExecutionStartEvent;
        // `toolCallId` is the Pi SDK's per-call identifier; forwarding it lets
        // sinks correlate start/end events when multiple tools run concurrently
        // (the LLM can dispatch a parallel batch and the results land
        // out-of-order). Optional — omitted from `data` when the SDK gave none.
        if (e.toolCallId !== undefined) toolCallStarts.set(e.toolCallId, Date.now());
        const integration = integrationOfTool(e.toolName);
        fire(
          buildToolStartProgress(
            { runId, timestamp: Date.now() },
            {
              tool: e.toolName,
              // Same cap and marker as the result: an argument (a file to write)
              // is as unbounded as a result, and the platform stores one row each.
              args: truncateToolResult(e.args, options.toolResultByteLimit),
              ...(e.toolCallId !== undefined ? { toolCallId: e.toolCallId } : {}),
              ...(integration !== undefined ? { integration } : {}),
            },
          ),
        );
        break;
      }

      case "tool_execution_end": {
        // Symmetric counterpart of `tool_execution_start`. Forwards the tool's
        // result (truncated to TOOL_RESULT_BYTE_LIMIT) and an explicit `isError`
        // flag so sinks can colour-code success vs error paths without
        // re-parsing the result. Same `appstrate.progress` envelope as the start
        // event (shared builder) — adding a new canonical type would force a
        // migration on every consumer (web, run_logs, JSONL, HTTP sink) for
        // marginal gain over the discriminator `data.result !== undefined`.
        const e = event as PiToolExecutionEndEvent;
        const tool = e.toolName ?? "unknown";
        // Stamp the call's wall time when we saw its start. `delete` keeps the
        // map bounded by in-flight calls; a result with no id, or one whose
        // start we never observed, yields no `durationMs` at all — omission is
        // honest, a zero would read as an instant call.
        const startedAt = e.toolCallId !== undefined ? toolCallStarts.get(e.toolCallId) : undefined;
        if (e.toolCallId !== undefined) toolCallStarts.delete(e.toolCallId);
        const integration = integrationOfTool(e.toolName);
        fire(
          buildToolResultProgress(
            { runId, timestamp: Date.now() },
            {
              tool,
              result: truncateToolResult(e.result, options.toolResultByteLimit),
              isError: e.isError === true,
              ...(e.toolCallId !== undefined ? { toolCallId: e.toolCallId } : {}),
              ...(startedAt !== undefined ? { durationMs: Date.now() - startedAt } : {}),
              ...(integration !== undefined ? { integration } : {}),
            },
          ),
        );
        // The first verdict stands: calls of the same batch still settle
        // after the abort.
        if (outputSettled() || !outputRequired || tool !== OUTPUT_TOOL_NAME) break;
        if (e.isError !== true) {
          outputCompleted = true;
          options.onOutputSettled?.();
          break;
        }
        outputRejections += 1;
        if (outputRejections >= MAX_OUTPUT_REJECTIONS) {
          outputExhausted = {
            code: "terminal_tool_rejected",
            message:
              `The \`${tool}\` tool refused ${outputRejections} calls from the agent, so the ` +
              "run was stopped instead of retrying until its timeout. Each refusal is in the run log.",
          };
          fire(buildError({ runId, timestamp: Date.now() }, outputExhausted.message));
          options.onOutputSettled?.();
        }
        break;
      }

      case "agent_end": {
        fire(buildMetric({ runId, timestamp: Date.now() }, { ...totalUsage }, reportedCost()));
        break;
      }

      default:
        break;
    }
  });

  return {
    get outputCompleted(): boolean {
      return outputCompleted;
    },
    getUsage(): TokenUsage {
      return { ...totalUsage };
    },
    getCost(): number | undefined {
      return reportedCost();
    },
    getTerminalError(): RunError | undefined {
      if (outputExhausted) return outputExhausted;
      // Verdict on the LAST assistant turn. `isTerminalErrorStop` /
      // `terminalErrorMessage` are shared with the live `appstrate.error`
      // emit above, so the stamped status and the `run_logs` trail can
      // never disagree on what counts as a terminal failure.
      // A trailing "aborted" turn the run asked for (early stop after
      // `output`, a cancel, the watchdog) is not a failure.
      if (
        isRequestedStopAbort(lastAssistantStopReason, lastAssistantErrorMessage, stopRequested())
      ) {
        return undefined;
      }
      if (!isTerminalErrorStop(lastAssistantStopReason)) {
        return undefined;
      }
      const message = terminalErrorMessage(lastAssistantErrorMessage);
      return {
        code: "adapter_error",
        message,
        context: { error_category: classifyModelError({ message }).category },
      };
    },
    getLastUpstreamError(): { stopReason: string; message: string } | undefined {
      if (lastUpstreamStopReason === undefined) return undefined;
      // Same message resolution as the terminal verdict (`terminalErrorMessage`
      // is shared) so the two can never describe one failed turn with two
      // different strings.
      return {
        stopReason: lastUpstreamStopReason,
        message: terminalErrorMessage(lastUpstreamErrorMessage),
      };
    },
    async settlePending(): Promise<void> {
      // Snapshot the current pending set: events fired AFTER settlePending
      // is called are not part of this drain window. In practice the
      // caller (pi-runner.run, just before finalize) runs after the
      // SDK's session.prompt() has resolved, so no fresh events should
      // arrive — but the Set semantics keep us honest if the SDK ever
      // changes its quiescence guarantees.
      const snapshot = [...pendingFires];
      if (snapshot.length === 0) return;
      await Promise.allSettled(snapshot);
    },
  };
}
