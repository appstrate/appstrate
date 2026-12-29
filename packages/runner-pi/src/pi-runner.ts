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
 *   1. Drive the Pi session through the transcript driver (`transcript/driver.ts`)
 *      and send each settled entry to the sink as `appstrate.transcript.entry`,
 *      with the usage as `appstrate.metric`.
 *   2. Honour cancellation via the caller's `AbortSignal`, and its own
 *      wall-clock budget.
 *   3. Finalise the sink with the run's {@link RunResult}.
 *
 * What this module intentionally DOES NOT do:
 *   - Build the prompts. Callers provide them via
 *     {@link PiRunnerOptions.systemPrompt} and {@link PiRunnerOptions.task}
 *     (Appstrate passes the two halves of `renderPlatformPrompt`).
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
  type PiCodingAgentSdk,
  type Transport,
} from "./pi-sdk.ts";
import { routeModelRequests, type ModelRequestRoute } from "./model-requests.ts";
import {
  buildClientToolsExtension,
  buildOutputExtension,
  buildPublishFileExtension,
  OUTPUT_TOOL_NAME,
  type FileUploader,
} from "./harness-tools.ts";
import type { WorkspacePort } from "./workspace-port.ts";
import { createPiSession } from "./pi-session.ts";
import type { TokenBudget } from "./large-result/token-budget.ts";
import { presentationOf } from "./tool-integration.ts";
import {
  createTranscriptDriver,
  renameModel,
  type DrivableSession,
  type ToolCallStamp,
  type TranscriptDriver,
  type TranscriptDelta,
  type TranscriptDriverOptions,
  type TranscriptStepEntry,
} from "./transcript/driver.ts";
import {
  createAbortRace,
  DEADLINE_NUDGE_FRACTIONS,
  scheduleDeadlineNudges,
  settledWithin,
} from "./transcript/timing.ts";
import { createModelRequestMeter, type ModelRequestMeter } from "./transcript/usage.ts";
import {
  buildTranscriptHistory,
  givenText,
  piSummaryTokens,
  resolveSummaryCheckpoint,
  type TranscriptHistory,
  type TranscriptHost,
} from "./transcript/history.ts";
import { reconstructPiSession } from "./transcript/session.ts";
import { createEntryAnchors, type EntryAnchors } from "./transcript/anchors.ts";
import {
  createConversationReturn,
  createPromptReturn,
  type ConversationReturn,
  type GiveBack,
  type PromptReturn,
} from "./transcript/given-back.ts";
import {
  createContextGauge,
  type ContextGauge,
  type ContextMeasure,
} from "./transcript/context-gauge.ts";
import { lastCallText, limitModelCalls, type CallLimit } from "./call-limit.ts";
import { createFileRefusal } from "./file-refusal.ts";
import { openingCallExtension, type OpeningCall } from "./opening-call.ts";
import type { FileKind } from "./file-input.ts";
import type { PiImageContent } from "./attachment-inputs.ts";
import {
  createChildRunNotices,
  openRunsRefusal,
  type ChildRunNotices,
  type ChildRunPort,
} from "./child-runs.ts";
import { DEFAULT_CONTEXT_WINDOW } from "@appstrate/core/token-budget";
import type { ClientTool } from "@appstrate/core/client-tools";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import type { ModelApiShape } from "@appstrate/core/sidecar-types";
import {
  anthropicThinkingBudgets,
  DEFAULT_MODEL_REASONING_LEVEL,
  type ModelReasoningLevel,
} from "@appstrate/core/model-generation";
import { deriveResponseReserveTokens } from "@appstrate/core/token-budget";
import { classifyModelError } from "@appstrate/core/model-error";
import type { RunEvent, ExecutionContext } from "@appstrate/afps-runtime/types";
import { transcriptEntryEvent, transcriptStep } from "@appstrate/afps-runtime/events";
import {
  fitTranscriptEntry,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import type { EventReceipt } from "@appstrate/afps-runtime/interfaces";
import {
  buildMetric,
  emptyRunResult,
  finalizeThrownFailure,
  type RunError,
  type RunOptions,
  type TerminalRunResult,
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
  // Pi refuses to build this request, so the provider would never answer it.
  if (level === "max" && model.api === "google-generative-ai") return model;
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

/** How a loop ended, for its closing `turn_end` step ({@link PiRunnerOptions.turnEnd}). */
export interface LoopEnding {
  /**
   * `cancelled`: its caller stopped it. `deadline`: its time ran out, with no failure of its model.
   * `error`: it failed. `stop`: it settled on its own.
   */
  finishReason: "stop" | "error" | "cancelled" | "deadline";
  /** It ends on a question to the person ({@link PiRunnerOptions.question}): neither failed nor cancelled. */
  asked?: TerminalRunResult["asked"];
  /** The failure it ends on, which a cancel may have cut short. */
  error?: RunError;
  modelCalls: number;
  /** {@link PiRunnerOptions.maxModelCalls} stopped it before its last call. */
  callLimitReached: boolean;
  /** What the conversation's next request carries. Absent: no call told it. */
  context?: ContextMeasure;
}

export interface PiRunnerOptions {
  /** LLM model configuration passed to the Pi SDK. Required. */
  model: PiModelConfig;
  /** What transcript and errors call the model, when its `id` is an alias's backing. */
  modelName?: string;
  /** LLM API key. Registered on the session's model runtime under `model.provider`. */
  apiKey?: string;
  /**
   * No per-token rates for {@link model}; its zero rates are a placeholder the
   * Pi SDK's required `Model.cost` forced, so the runner omits cost entirely
   * rather than reporting a fabricated `0`. Token counts are unaffected.
   */
  unpriced?: boolean;
  /**
   * The instructions the model is given apart from the conversation (Pi's
   * system prompt, OpenTelemetry's `gen_ai.system_instructions`). In
   * Appstrate, the `systemPrompt` of `renderPlatformPrompt`. Recorded once,
   * first in the transcript, as a `system` message.
   */
  systemPrompt: string;
  /**
   * The run's task: the first user message, which opens the run's one turn.
   * In Appstrate, the `task` of `renderPlatformPrompt` (the run's data, then
   * the agent's prompt). Minimal consumers can pass
   * `renderPrompt({ template: bundle.prompt, context })`. Given in parts, the
   * model reads them a blank line apart, and the transcript holds one text part
   * for each.
   */
  task: string | readonly string[];
  /**
   * {@link task} is on the transcript already, under this id: it is recorded by no entry, and a
   * summary whose first kept entry is not known keeps its history from it.
   */
  taskEntryId?: string;
  /**
   * Files given with {@link task}: `images` as they are, and `texts`, what the model reads of the
   * others, before the task. For this session's requests alone: neither is on the transcript.
   */
  attachments?: { images?: readonly PiImageContent[]; texts?: readonly string[] };
  /**
   * The transcripts of the runs this one goes on from, oldest first, up to its own task: the
   * conversation the session opens on. `host` says which model wrote each message.
   */
  history?: { entries: readonly TranscriptEntry[]; host: TranscriptHost };
  /**
   * The agent's prompt, as {@link task} or {@link history} holds it: once a summary replaced the
   * message it was in, it is given back beside the summary. Omitted: nothing is.
   */
  agentPrompt?: string;
  /**
   * What the host gives back beside a summary: asked when the session opens on one, then after
   * each summary the loop makes, before the next request. Never set with {@link agentPrompt}: each
   * is sized on the whole room the summary leaves.
   */
  giveBack?: GiveBack;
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
  /** Extensions that edit each request's payload as it leaves, after every other one. */
  wireExtensionFactories?: ExtensionFactory[];
  /**
   * The budget the results of {@link extensionFactories}' tools go through (`largeResultFinisher`):
   * the session reports to it the room its context has. `null`: no result is budgeted.
   */
  toolBudget: TokenBudget | null;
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
   * recording an `output` step), and that tool's first successful call ends the
   * run: once the calls made beside it have finished, the runner aborts the Pi
   * session instead of paying one more LLM round-trip for a trailing text-only
   * turn whose content is never delivered (the platform's communication contract
   * routes everything through tools). The abort is recognised by the transcript
   * driver and does NOT count as a terminal failure. A run that ends without
   * calling it gets one corrective re-prompt. Omitted: no `output` tool, and the
   * SDK's natural stop.
   */
  outputSchema?: Record<string, unknown>;
  /**
   * The tools of the application that launched the run, which executes them itself: offered after
   * every other tool, in this order. A valid call is handed over: it ends the run as a success,
   * as the first `output` does, with no response in the transcript and `handedOver` in the result.
   * Their names must be no other tool's.
   */
  clientTools?: readonly ClientTool[];
  /**
   * The tool that asks the person the run answers: offered last, and handed over as a call to one of
   * {@link clientTools}, one call per message of the model. The run it ends is `input_required`,
   * whatever was handed over beside it.
   */
  question?: ClientTool;
  /**
   * Uploads a workspace file as a durable file of the run. When set, the
   * runner registers the `publish_file` tool around it, recording a
   * `file_published` step. Omitted: no `publish_file` tool.
   * A loop with no workspace ({@link noWorkspace}) takes one without `path`: text only.
   */
  fileUploader?: FileUploader;
  /** The runs this run launched (`child-runs.ts`). Omitted: a loop that can launch none. */
  childRuns?: ChildRunPort;
  /**
   * The conversation this run is a turn of, as its provider is told it (`piSessionId`): the key of
   * its prompt cache, and nothing else. Two runs that continue the same one may share it at once:
   * each has a session of its own. Omitted: Pi draws one for the session.
   */
  sessionId?: string;
  /** Pi SDK retry on transient 429/5xx. Default `true`; off when an outer layer retries. */
  modelRetry?: boolean;
  /** How many times {@link modelRetry} asks again. Default {@link MODEL_RETRIES}. */
  maxModelRetries?: number;
  /**
   * Most model calls of the loop, at least 2. Its tools stop one call before, and the last one
   * answers with none (with `output` alone, when the run owes it). Default: no limit.
   */
  maxModelCalls?: number;
  /** The call the loop opens on: its model is asked only once that call left the turn open. */
  openingCall?: OpeningCall;
  /**
   * What the end of `context.timeoutSeconds` makes of the run. `timeout` (the default): its
   * failure. `answer`: a normal end, with what was written, recorded by a `deadline` step; the
   * model is then not told of the time it has left.
   */
  onDeadline?: "timeout" | "answer";
  /**
   * How each model request leaves a loop with no sidecar: its transport, and for a subscription
   * the credential of the moment and the stream bounds the sidecar would apply. Absent: the
   * session's key, as registered, over the global `fetch`.
   */
  modelRequests?: ModelRequestRoute;
  /** Sees every model request of the session. Default: the runner's own. */
  requestMeter?: ModelRequestMeter;
  /** Pi SDK context compaction. Default `true`; see {@link derivePiCompactionSettings}. */
  modelCompaction?: boolean;
  /**
   * {@link model}'s window is `DEFAULT_CONTEXT_WINDOW`, the launcher declared none: each assistant
   * message records it as `context_window_assumed`.
   */
  contextWindowAssumed?: true;
  /**
   * How the host's launch went before the runner started: `startedAt` (epoch ms) is the instant
   * the run began, and `phases` the durations (ms) of the host's own steps. They ride on the
   * `runtime_ready` step, whose `total_to_ready_ms` then counts from `startedAt`.
   */
  launch?: { startedAt: number; phases: Readonly<Record<string, number>> };
  /**
   * Per-tool-call byte cap on the transcript, applied to a call's arguments, but
   * for those handed over ({@link clientTools}, {@link question}), and to its response. Default
   * `DEFAULT_TOOL_RESULT_BYTE_LIMIT`.
   */
  toolResultByteLimit?: number;
  /**
   * The pieces of the assistant message being streamed, as they arrive; never stored (the settled
   * message is a transcript entry). For a host that shows the message live.
   */
  onDelta?: (delta: TranscriptDelta) => void;
  /**
   * What the transcript records of a call, in place of `presented`, how its tool's definition shows
   * it; the runner itself marks those it hands over.
   */
  toolCallStamp?: (
    toolName: string,
    args: unknown,
    presented: ToolPresentation | undefined,
  ) => ToolCallStamp | undefined;
  /** What the transcript records of a response. Default: what the model reads of it. */
  toolResponse?: TranscriptDriverOptions["toolResponse"];
  /**
   * The data of the `turn_end` step that closes the transcript, however the loop ends; stored
   * before the wait for the requests a stopped loop left in flight. Omitted: no such step.
   */
  turnEnd?: (ending: LoopEnding) => Record<string, unknown>;
  /** The error of a loop that threw, whose model is then renamed. Default: its message and stack. */
  describeFailure?: (error: unknown) => RunError;
  /** The loop makes no call any more; the entries it handed over may still be stored. */
  onLoopEnd?: () => void;
  /** The provider refused the files of these kinds: the loop went on without them. */
  onFilesWithheld?: (kinds: readonly FileKind[]) => void;
  /** How long a stopped session, then its last requests, may take. Default 10 s. */
  stopGraceMs?: number;
  /** `false`: a tool's images reach the model as they are, never decoded nor resized. */
  resizeToolImages?: false;
  /** Builds the session in place of the SDK's `createAgentSession`. */
  createAgentSession?: PiCodingAgentSdk["createAgentSession"];
  /**
   * The loop runs in a host process, not in a workspace of its own: no Pi built-in tool (read,
   * bash, edit, write, grep, find, ls), and credentials held in memory for
   * this session only, so nothing touches the host's file system on the model's behalf.
   * {@link cwd}, {@link agentDir} and {@link authStoragePath} are then unused: the session works
   * in {@link HOSTED_SESSION_CWD}, which Pi names in the system prompt, instead of the host's.
   */
  noWorkspace?: true;
  /**
   * The loop runs in a host process and its workspace is somewhere else (a sandbox), reached
   * through {@link WorkspacePort}: the session is set up as with {@link noWorkspace} (no Pi
   * built-in tool, no search tool, credentials in memory, the caller's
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
 * Nothing is written there: such a session has no file tool and keeps its
 * credentials and session in memory.
 */
const HOSTED_SESSION_CWD = "/tmp";
const HOSTED_SESSION_AGENT_DIR = "/tmp/pi-hosted";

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
 * is OURS: the fallback-resolved number this session really runs against, the
 * denominator of a context gauge (meaningful with compaction off too).
 * Returning it here keeps the fallback in ONE place, so the number a caller
 * reports cannot drift from the number handed to the SDK.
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
 *   may truncate large payloads"), which lands in the run's transcript.
 *   2000 chars is well past any real provider error.
 * - `UPSTREAM_SUMMARY_MAX_CHARS` bounds the HUMAN copy appended to
 *   `RunError.message` — a tenth of the archival budget, because that channel
 *   is ONE line of a Journal entry and the `runs.error` text column, not an
 *   archive. The full-length copy always remains in `context.upstream.message`,
 *   so tightening this loses nothing.
 */
const UPSTREAM_MESSAGE_MAX_CHARS = 2000;
const UPSTREAM_SUMMARY_MAX_CHARS = UPSTREAM_MESSAGE_MAX_CHARS / 10;

/**
 * Collapse a provider failure string to ONE bounded line for the human
 * channel. The collapse is not cosmetic: the Journal's copy and search read a
 * step as one line (`itemAsText`, packages/ui/src/transcript/transcript-rows.ts),
 * so a multi-line JSON error body would desynchronise a copy that joins
 * entries by line.
 * Collapsing runs of whitespace (not just newlines) also strips the indentation
 * of a pretty-printed JSON body, which is what makes 200 chars enough to carry
 * the meaningful part. Collapse BEFORE slicing so the cap counts visible
 * characters rather than indentation.
 */
function summarizeUpstreamMessage(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, UPSTREAM_SUMMARY_MAX_CHARS).trimEnd();
}

/**
 * The error of a run its time budget ended. The watchdog knows only that the budget ran out; the
 * driver knows why the run was making no headway: the last failed model turn. Deliberately not
 * `terminalError()`, the verdict on the FINAL turn, which returns undefined for exactly the shape
 * seen here: a run cut off mid-retry-loop, whose last turn never settled into a terminal error.
 */
function timeoutError(timeoutSeconds: number, driver: TranscriptDriver | undefined): RunError {
  const upstream = driver?.lastUpstreamError();
  // The cause travels the HUMAN channel too: `RunError.message` is what reaches `runs.error`. The
  // sentence stays the PREFIX, verbatim, so a run with no upstream cause keeps the same message.
  const cause = upstream
    ? ` — the model provider returned an error during the run: ${summarizeUpstreamMessage(upstream.message)}`
    : "";
  return {
    // `timeout` is the stable branch key sinks and webhooks match on.
    code: "timeout",
    message: `Run timed out after ${timeoutSeconds}s${cause}`,
    // Omitted ENTIRELY when no turn ever errored: an empty `context` would read as "we looked
    // upstream and it was fine". Its keys are snake_case: this is data on the wire (the finalize
    // body and the `error` step's data).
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
}

/** What `run` reads of an open loop besides its driver, however it ends. */
interface LoopParts {
  limit?: CallLimit;
  gauge?: ContextGauge;
  files?: Pick<ReturnType<typeof createFileRefusal>, "withheldKinds" | "originalError">;
}

// Compile error if appstrate ever declares an apiShape Pi does not know.
type _ApiShapeSubsetOfPi = ModelApiShape extends KnownApi ? true : never;
const _assertApiShapeSubsetOfPi: _ApiShapeSubsetOfPi = true;
void _assertApiShapeSubsetOfPi;

export class PiRunner {
  readonly name = "pi-runner";

  protected readonly opts: PiRunnerOptions;

  /** How long a model request still in flight when the loop stops may take to be counted. */
  protected readonly requestSettleGraceMs: number;

  constructor(opts: PiRunnerOptions) {
    if (opts.workspace && (opts.noWorkspace || opts.cwd !== undefined)) {
      throw new Error("PiRunner: `workspace` excludes `noWorkspace` and `cwd`");
    }
    if (opts.noWorkspace && opts.fileUploader?.path) {
      throw new Error("PiRunner: a loop with no workspace has no workspace file to publish");
    }
    if (opts.maxModelCalls !== undefined && opts.maxModelCalls < 2) {
      throw new Error("PiRunner: `maxModelCalls` is at least 2, the last one without tools");
    }
    this.opts = opts;
    this.requestSettleGraceMs = opts.stopGraceMs ?? SESSION_STOP_GRACE_MS;
  }

  /** The bundle is not read: its prompts and tools are the constructor's. */
  async run(options: Omit<RunOptions, "bundle"> & Partial<RunOptions>): Promise<void> {
    const { context, eventSink, signal } = options;
    signal?.throwIfAborted();

    const runId = context.runId;
    const output = emptyRunResult();

    const emit = async (event: RunEvent): Promise<void> => {
      await eventSink.handle(event);
    };
    const internalSink: InternalSink = {
      emit: (event) => eventSink.handle(event),
      recordOutput: (data) => {
        output.output = data;
      },
    };

    // Captured by callback, not by return value, so a throw out of the session still finds the
    // driver's usage and verdict for the failure finalize.
    let driver: TranscriptDriver | undefined;
    let parts: LoopParts = {};
    const captureLoop = (opened: TranscriptDriver, itsParts: LoopParts = {}): void => {
      driver = opened;
      parts = itsParts;
    };
    const zeroUsage = { input_tokens: 0, output_tokens: 0 };

    // Hard timeout watchdog. An internal controller fires on EITHER the AFPS
    // `signal` (cancellation, forwarded below) OR this run's wall-clock budget,
    // measured from `runStart` (boot/cold-start already excluded — the platform
    // arms a longer safety net that folds it in). `executeSession` races the
    // prompt against THIS combined signal; how the run ends reads the ORIGINAL
    // `signal`: a real cancel (signal.aborted) is rethrown, a timeout
    // (signal.aborted === false) is a terminal of its own. The combined signal
    // is also the driver's requested stop: the aborted turn either stop leaves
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

    let thrown: { error: unknown } | undefined;
    try {
      await this.executeSession(context, internalSink, runController.signal, captureLoop);
    } catch (error) {
      thrown = { error };
    }
    clearRunTimeout();
    const cancelled = signal?.aborted === true;
    const outOfTime = timedOut && !cancelled;
    // Its time ran out and that is no failure: what it wrote stands, whatever the stop threw.
    const answered = outOfTime && this.opts.onDeadline === "answer";
    if (answered) thrown = undefined;

    const { model, modelName, onLoopEnd, onFilesWithheld, turnEnd } = this.opts;
    const loop = driver as TranscriptDriver | undefined;
    onLoopEnd?.();
    const withheld = parts.files?.withheldKinds() ?? [];
    if (withheld.length > 0) onFilesWithheld?.(withheld);

    /**
     * A request still running (a stopped one, a compaction, a cache warm) is paid: it gets the
     * grace to be counted before the usage is read or a cancel is rethrown.
     */
    const settleRequests = async (): Promise<void> => {
      if (loop) await settledWithin(loop.settleRequests(), this.requestSettleGraceMs);
    };
    /** Records a closing step after every entry the loop handed over. */
    const closingStep = async (...step: Parameters<typeof transcriptStep>): Promise<void> => {
      await loop?.settle();
      const { entry } = fitTranscriptEntry(transcriptStep(...step));
      await emit(transcriptEntryEvent(runId, entry)).catch(() => {});
    };
    const endTurn = async (
      finishReason: LoopEnding["finishReason"],
      error: RunError | undefined,
      asked?: TerminalRunResult["asked"],
    ): Promise<void> => {
      if (!turnEnd) return;
      // Settled first: the tokens given back beside a last summary are known once it is stored.
      await loop?.settle();
      const context = parts.gauge?.measure();
      const data = turnEnd({
        finishReason,
        ...(asked ? { asked } : {}),
        ...(error ? { error } : {}),
        modelCalls: loop?.modelCalls() ?? 0,
        callLimitReached: parts.limit?.reached ?? false,
        ...(context ? { context } : {}),
      });
      await closingStep("turn_end", "info", data);
    };
    const terminalError = (): RunError | undefined => {
      const error = loop?.terminalError();
      // A replay without its files refused in turn leaves the first refusal as the loop's error.
      const refusal = error && parts.files?.originalError();
      return refusal ? { ...error, message: renameModel(refusal, model.id, modelName) } : error;
    };

    if (thrown && cancelled) {
      await endTurn("cancelled", terminalError());
      await settleRequests();
      throw thrown.error;
    }
    if (thrown) {
      // The shared epilogue: `error` step, `turn_end`, then usage and cost once the last requests
      // are counted, and the finalize. A very early throw stamps an explicit zero usage.
      let failure: RunError | undefined;
      await finalizeThrownFailure({
        output,
        err: thrown.error,
        signal,
        runId,
        now: Date.now,
        emit,
        settlePending: async () => {
          await endTurn(outOfTime ? "deadline" : "error", failure);
          await settleRequests();
          await loop?.settle();
        },
        eventSink,
        usage: zeroUsage,
        // A runner-enforced timeout is a terminal of its own, distinct from a generic failure.
        ...(outOfTime ? { terminalStatus: "timeout" as const } : {}),
        buildError: (message, error) => {
          if (outOfTime) return (failure = timeoutError(timeoutSeconds, loop));
          const said: RunError = this.opts.describeFailure?.(error) ?? {
            message,
            stack: error instanceof Error ? error.stack : undefined,
          };
          return (failure = {
            ...said,
            message: renameModel(said.message, model.id, modelName),
            stack: renameModel(said.stack, model.id, modelName),
          });
        },
        stamp: (result) => {
          if (loop) Object.assign(result, { usage: loop.usage(), cost: loop.cost() });
          if (outOfTime) result.durationMs = Date.now() - runStart;
        },
      });
      return;
    }

    // Authoritative terminal verdict, latched by the driver from the event
    // stream (never read from `session.state.messages`, where trailing
    // toolResults or compaction summaries would mask the final assistant turn).
    const error = terminalError();
    if (answered && !error) {
      await closingStep("deadline", "warn", { deadline_ms: Math.round(timeoutSeconds * 1000) });
    }
    // The id of the question's entry is known once it is stored.
    await loop?.settle();
    const asked = error || cancelled ? undefined : loop?.asked;
    await endTurn(
      cancelled ? "cancelled" : error ? "error" : answered ? "deadline" : "stop",
      error,
      asked,
    );
    await settleRequests();
    const result: TerminalRunResult = {
      ...output,
      status: error ? "failed" : asked ? "input_required" : "success",
      ...(error ? { error } : {}),
      ...(loop?.handedOver && !error && !asked ? { handedOver: true } : {}),
      ...(asked ? { asked } : {}),
      ...(answered && !error ? { cutAtDeadline: true } : {}),
      // Authoritative usage + cost travel with the finalize body, so the platform
      // does not depend on the side-channel `appstrate.metric` having landed.
      usage: loop?.usage() ?? zeroUsage,
      ...(loop ? { cost: loop.cost() } : {}),
    };
    // Drain the driver's writes BEFORE finalize: finalize closes the sink, and a write landing
    // after it is refused.
    await loop?.settle();
    await eventSink.finalize(result);
  }

  /**
   * Drive one Pi SDK session to completion. The terminal verdict is NOT returned
   * here — the driver latches it as the session streams, and `run()` reads it
   * after this resolves. `signal` is aborted when a stop was requested, by the
   * caller (a cancel) or by the timeout watchdog: it stops the session and is
   * the driver's requested stop.
   */
  protected async executeSession(
    context: ExecutionContext,
    internalSink: InternalSink,
    signal: AbortSignal | undefined,
    onLoopReady?: (driver: TranscriptDriver, parts?: LoopParts) => void,
  ): Promise<void> {
    const { model, apiKey, systemPrompt, history, agentPrompt, taskEntryId, attachments } =
      this.opts;
    const taskParts = typeof this.opts.task === "string" ? [this.opts.task] : this.opts.task;
    // The task last: a summary that keeps the message is known by the agent's prompt it ends on.
    const promptText = [...(attachments?.texts ?? []), ...taskParts].join("\n\n");
    const stopGraceMs = this.opts.stopGraceMs ?? SESSION_STOP_GRACE_MS;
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

    const budget = derivePiCompactionSettings(model, {
      enabled: this.opts.modelCompaction ?? true,
    });

    const baseTokens = sdk.estimateTokens({
      role: "user",
      content: [{ type: "text", text: systemPrompt }],
      timestamp: 0,
    });
    const promptReturn = agentPrompt
      ? createPromptReturn(agentPrompt, sdk, { baseTokens, sizing: budget })
      : undefined;
    const { giveBack } = this.opts;
    // The conversation as a later turn reads it, this loop's entries added as they are stored.
    const conversation: TranscriptEntry[] = giveBack ? [...(history?.entries ?? [])] : [];
    const keepEntry = (id: string, entry: TranscriptEntryBody): void => {
      if (giveBack) conversation.push({ ...entry, id, turn_id: context.runId });
    };
    const conversationReturn = giveBack
      ? createConversationReturn(conversation, giveBack, sdk, { baseTokens, sizing: budget })
      : undefined;
    const opening = openingHistory(history, sessionModel, {
      sdk,
      baseTokens,
      promptReturn,
      conversationReturn,
    });
    const { session: sessionManager, origins } = reconstructPiSession(sdk.SessionManager, opening, {
      cwd,
      ...(this.opts.sessionId ? { id: this.opts.sessionId } : {}),
    });
    const anchors = createEntryAnchors(sessionManager, origins, signal);
    const taskEntry: TranscriptEntryBody = {
      kind: "message",
      role: "user",
      parts: taskParts.map((content) => ({ type: "text", content })),
    };
    if (taskEntryId !== undefined) {
      anchors.stored(promptText, taskEntryId);
      keepEntry(taskEntryId, taskEntry);
    }
    markSetup("historyMs");

    // The driver exists before any prompt, so before any harness tool runs. An
    // accepted `output` is folded into the run's result unbounded: the step the
    // transcript keeps is bounded like every entry.
    let driver: TranscriptDriver | undefined;
    const recordHarnessStep = async (step: TranscriptStepEntry): Promise<void> => {
      if (step.type === "output") internalSink.recordOutput(step.data.output);
      await driver?.emitEntry(step);
    };
    const { outputSchema, fileUploader, childRuns, clientTools = [], question } = this.opts;
    const handedOverTools = question ? [...clientTools, question] : clientTools;
    const clientToolNames = new Set(clientTools.map(({ name }) => name));
    const outputRequired = outputSchema !== undefined;
    const harnessExtensions: ExtensionFactory[] = [
      ...(outputRequired
        ? [
            buildOutputExtension(
              outputSchema,
              recordHarnessStep,
              childRuns
                ? async () => {
                    const refused = await openRunsRefusal(childRuns, OUTPUT_TOOL_NAME);
                    if (refused) driver?.deferOutput();
                    return refused;
                  }
                : undefined,
            ),
          ]
        : []),
      ...(fileUploader ? [buildPublishFileExtension(fileUploader, recordHarnessStep)] : []),
      ...(handedOverTools.length > 0
        ? [
            buildClientToolsExtension(
              handedOverTools,
              async (tool, toolCallId) =>
                driver?.clientCallRefusal(toolCallId) ??
                (childRuns && (await openRunsRefusal(childRuns, tool))),
            ),
          ]
        : []),
      ...(hosted ? [workspacelessPrompt(systemPrompt)] : []),
      ...(this.opts.openingCall
        ? [openingCallExtension(this.opts.openingCall, () => session.agent)]
        : []),
      ...(promptReturn ? [promptReturn.extension] : []),
      ...(conversationReturn ? [conversationReturn.extension] : []),
      anchors.extension,
    ];
    const requests = this.opts.requestMeter ?? createModelRequestMeter();
    const files = createFileRefusal(sessionModel.api);
    // From here: a session still being built is left as soon as the run is stopped.
    const abortRace = createAbortRace(signal, () => new Error("Run cancelled"));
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
      toolBudget: this.opts.toolBudget,
      ...(this.opts.temperature !== undefined ? { temperature: this.opts.temperature } : {}),
      // Last: the file refusal judges and edits the payload exactly as it goes on the wire.
      wireExtensionFactories: [...(this.opts.wireExtensionFactories ?? []), files.extension],
      sessionManager,
      compaction: budget.compaction,
      transport: this.opts.transport ?? "auto",
      // Pi SDK's built-in retry covers transient 429/5xx upstream — including
      // OpenAI's mid-stream 5xx `server_error`, which the Codex/Responses
      // adapter surfaces as a failed turn. It waits 2, 4, 8 then 16 s and reads
      // no `Retry-After`: it rides out a blip. A subscription's exhausted quota
      // lasts hours: waiting longer would only hold the run's slot.
      // Opt-out: {@link PiRunnerOptions.modelRetry}.
      retry:
        this.opts.modelRetry === false
          ? { enabled: false }
          : { enabled: true, maxRetries: this.opts.maxModelRetries ?? MODEL_RETRIES },
      ...(this.opts.resizeToolImages === false ? { autoResizeImages: false as const } : {}),
      builtinTools: !hosted,
      ...(this.opts.modelRequests
        ? {
            onModelRuntime: (modelRuntime: ModelRuntime) =>
              routeModelRequests(modelRuntime, this.opts.modelRequests!),
          }
        : {}),
      requestMeter: requests,
      step: async (step, work) => {
        const done = await abortRace.race(work);
        if (step === "modelRuntime") markSetup("modelRuntimeMs");
        if (step === "resourceLoader") markSetup("resourceLoaderMs");
        return done;
      },
      ...(this.opts.createAgentSession ? { createAgentSession: this.opts.createAgentSession } : {}),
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
    let notices: ChildRunNotices | undefined;
    try {
      // Widen the tool set BEFORE the first prompt — see {@link enableSearchTools}
      // for why this placement is the cheap one. The search tools are built-ins.
      if (!hosted) enableSearchTools(session);
      // Last of all: the agent's own tools stay the prefix its provider cached.
      if (handedOverTools.length > 0) {
        session.setActiveToolsByName([
          ...session.getActiveToolNames(),
          ...handedOverTools.map(({ name }) => name),
        ]);
      }

      const gauge = createContextGauge({
        sizing: budget,
        ...(this.opts.contextWindowAssumed ? { assumed: true } : {}),
        tokensOf: sdk.calculateContextTokens,
      });
      driver = driveRunTranscript(session, internalSink, context.runId, {
        requests,
        ...(this.opts.modelName !== undefined ? { model: this.opts.modelName } : {}),
        outputRequired,
        contextWindow: {
          tokens: budget.contextWindow,
          ...(this.opts.contextWindowAssumed ? { assumed: true } : {}),
        },
        cost: sessionModel.cost,
        ...(this.opts.unpriced ? { unpriced: true } : {}),
        ...(this.opts.toolResultByteLimit !== undefined
          ? { toolResultByteLimit: this.opts.toolResultByteLimit }
          : {}),
        ...(this.opts.onDelta ? { onDelta: this.opts.onDelta } : {}),
        toolCallStamp: (toolName, args) => {
          const { toolCallStamp: hostStamp } = this.opts;
          const presentation = presentationOf(session.getToolDefinition(toolName), args);
          return {
            ...(hostStamp ? hostStamp(toolName, args, presentation) : { presentation }),
            ...(clientToolNames.has(toolName) ? { client: true as const } : {}),
            ...(toolName === question?.name ? { question: true as const } : {}),
          };
        },
        ...(this.opts.toolResponse ? { toolResponse: this.opts.toolResponse } : {}),
        ...(signal ? { stopSignal: signal } : {}),
        anchors,
        taskText: promptText,
        ...(taskEntryId !== undefined ? { taskEntryId } : {}),
        gauge,
        onStored: keepEntry,
        onSummary: async (summary, stored) => {
          promptReturn?.summarized(summary);
          return (await conversationReturn?.summarized(stored)) ?? 0;
        },
        // Abort the SDK loop at the end of the turn that settled the run (`output` delivered or
        // refused too often, a call handed over). `session.abort()` resolves once the agent
        // is idle; detached because the driver callback is synchronous. What is queued is
        // dropped first: Pi would deliver it, on the transcript, to a model that is asked nothing.
        onLoopSettled: () => {
          session.clearQueue();
          void session.abort().catch(() => {});
        },
      });
      const loopDriver = driver;
      const { maxModelCalls } = this.opts;
      const limit =
        maxModelCalls === undefined
          ? undefined
          : limitModelCalls(session, { max: maxModelCalls, calls: () => loopDriver.modelCalls() });
      onLoopReady?.(driver, { gauge, files, ...(limit ? { limit } : {}) });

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

      /**
       * Starts a prompt on a live signal only, and races it against the signal so the caller's
       * abort bubbles up at once.
       */
      const prompt = (text: string, images: readonly PiImageContent[] = []): Promise<unknown> => {
        if (signal?.aborted) return Promise.reject(abortRace.reason());
        if (images.length > 0 && this.opts.resizeToolImages !== false) {
          sendPromptImagesAsGiven(session);
        }
        // A text starting with "/" is prose, never a Pi command.
        const started = session.prompt(text, {
          expandPromptTemplates: false,
          ...(images.length > 0 ? { images: [...images] } : {}),
        });
        prompts.push(started);
        return abortRace.race(started);
      };

      // Mid-run wall-clock steering: the agent has no clock, the budget is stated
      // once, in its task. The checkpoints count from here, after session
      // construction, a delta D after the watchdog's `runStart`: each nudge fires D
      // late and advertises D seconds more than the watchdog grants. Accepted: D is
      // sub-second to a few seconds against budgets of minutes. A checkpoint passing while the
      // run waits for its child runs reaches no model: the next wake-up turn states the time left.
      const timeoutSeconds = context.timeoutSeconds ?? 0;
      const budgetStart = Date.now();
      const answersOnDeadline = this.opts.onDeadline === "answer";
      const cancelDeadlineNudges = scheduleDeadlineNudges({
        timeoutSeconds: answersOnDeadline ? 0 : timeoutSeconds,
        session,
        emitStep: (step) => driver!.emitEntry(step),
      });
      const timeLeft = (): string | undefined => {
        const elapsed = (Date.now() - budgetStart) / 1000;
        if (answersOnDeadline || timeoutSeconds <= 0) return;
        if (elapsed < timeoutSeconds * DEADLINE_NUDGE_FRACTIONS[0]) return;
        const left = Math.max(0, Math.round(timeoutSeconds - elapsed));
        return `Time check: about ${left} seconds remain of your ${timeoutSeconds}-second budget.`;
      };
      if (childRuns) {
        notices = createChildRunNotices({
          port: childRuns,
          session,
          emitStep: (step) => driver!.emitEntry(step),
          stop: () => driver!.completed || driver!.terminalError() !== undefined,
        });
      }
      markSetup("createSessionMs");
      // The system instructions first, once (a model request carries them apart from the
      // conversation), then the task, which opens the run's one turn; Pi's echo of it is no entry.
      // Recorded in this order, and not waited for: the model is asked meanwhile.
      if (systemPrompt) {
        void driver.emitEntry({
          kind: "message",
          role: "system",
          parts: [{ type: "text", content: systemPrompt }],
        });
      }
      if (taskEntryId === undefined) void driver.emitEntry(taskEntry);
      void driver.emitStep("runtime_ready", "info", {
        ...(this.opts.launch
          ? {
              total_to_ready_ms: Math.max(0, Date.now() - this.opts.launch.startedAt),
              ...this.opts.launch.phases,
            }
          : {}),
        session_setup_ms: Math.round(performance.now() - setupStart),
        model_runtime_ms: setupTimings.modelRuntimeMs,
        resource_loader_ms: setupTimings.resourceLoaderMs,
        create_session_ms: setupTimings.createSessionMs,
        ...(history
          ? {
              history: {
                ms: setupTimings.historyMs,
                entries: opening.sourceEntryCount,
                tool_calls: opening.toolCallCount,
                tool_results: opening.toolResultCount,
                context_tokens: opening.contextTokens,
                summarized: opening.summary !== undefined,
              },
            }
          : {}),
      });
      try {
        await prompt(promptText, attachments?.images);
        // Once the last call alone is left, the ends of child runs wait for it.
        const held: string[] = [];
        if (notices) {
          await abortRace.race(
            notices.settle({
              prompt: async (text) => {
                if (limit?.spent()) held.push(text);
                else await prompt(text);
              },
              signal,
              time: timeLeft,
            }),
          );
        }
        if (limit && (limit.reached || held.length > 0)) {
          await makeLastCall({ driver, limit, outputRequired, held, prompt });
        }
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
        driver,
        outputRequired: outputRequired && !limit?.spent(),
        signal,
        prompt,
        ...(hosted ? { readTool: this.opts.workspace?.readToolName ?? null } : {}),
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
      notices?.dispose();
      signal?.removeEventListener("abort", stopSession);
      // The caller heard of the abort at once (the race above). The session is released once its
      // stop and its prompts settle — `dispose()` under a prompt still preparing would leave the
      // run it starts unwatched — within a bound, as a tool that ignores its signal never lets
      // the agent idle.
      if (signal?.aborted) {
        const released = await settledWithin(
          Promise.allSettled([stopping, ...prompts]),
          stopGraceMs,
        );
        if (!released) {
          process.stderr.write(
            formatLogLine("warn", "[pi-runner] stopped session still busy — released anyway", {
              graceMs: stopGraceMs,
            }),
          );
        }
      }
      session.dispose();
    }
  }
}

// ─── Last call of a limited loop ───────────────────────────────────

/** The call a {@link CallLimit} kept, after the news of child runs `held` for it. */
async function makeLastCall({
  driver,
  limit,
  outputRequired,
  held,
  prompt,
}: {
  driver: TranscriptDriver;
  limit: CallLimit;
  outputRequired: boolean;
  held: readonly string[];
  prompt: (text: string) => Promise<unknown>;
}): Promise<void> {
  if (driver.completed || driver.terminalError() !== undefined) return;
  const text = lastCallText(outputRequired);
  void driver.emitStep("reprompt", "info", { text, reason: "tool_step_budget" });
  limit.openLastCall(outputRequired ? [OUTPUT_TOOL_NAME] : []);
  await prompt([...held, text].join("\n\n"));
}

// ─── Missing-`output` re-prompt ────────────────────────────────────

/**
 * The only tools the corrective turn may use.
 *
 * `output` is the point of the turn. The read tool (`read`, or the sandbox's
 * read tool for a workspace reached through a port; none for a loop with no
 * workspace) is there because the findings may no longer be in context: an
 * agent may build its work in files of its workspace, and Pi auto-compaction
 * (on unless `MODEL_COMPACTION_ENABLED=false`, see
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
      "yourself in your workspace if their contents are no longer in " +
      "context; do not call any other tool") +
  ", do not research anything new, and do not reply with plain text.";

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
 * (`services/run-event-ingestion.ts`) — session closed, context gone, run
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
 *  2. the loop has not completed — a successful `output`, or a call handed over,
 *     means the run is already semantically done (and the SDK loop was aborted early).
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
 * Records a warn-level `reprompt` step carrying the instruction BEFORE the
 * retry, so output-contract drift is measurable in the transcript. A failed
 * write is swallowed: losing the step must never cost the run its turn.
 *
 * Exported for unit testing; the production caller is `PiRunner.executeSession`.
 *
 * @returns `true` when the corrective turn was issued, `false` when a guard
 *   declined it.
 * @internal
 */
export async function maybeRepromptForOutput(opts: {
  session: PromptableSession;
  driver: Pick<TranscriptDriver, "completed" | "terminalError" | "emitStep">;
  /** The agent declared an `output.schema`: the run owes one `output` call. */
  outputRequired: boolean;
  signal?: AbortSignal;
  /**
   * Starts the corrective prompt: the runner's, which refuses an aborted run and races the
   * prompt against its signal. `session.prompt` by default.
   */
  prompt?: (text: string) => Promise<unknown>;
  /** The tool that re-opens a workspace file: `read` by default, `null` for none. */
  readTool?: string | null;
}): Promise<boolean> {
  const { session, driver, outputRequired, signal } = opts;
  const readTool = opts.readTool === undefined ? "read" : opts.readTool;
  if (!outputRequired) return false;
  if (driver.completed) return false;
  if (signal?.aborted) return false;
  if (driver.terminalError() !== undefined) return false;

  const instruction = outputRepromptInstruction(readTool);
  await driver
    .emitStep("reprompt", "warn", { message: instruction, attempt: 1, max_attempts: 1 })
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

  await (opts.prompt ?? ((text) => session.prompt(text)))(instruction);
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
 * the SDK's `ToolInfo`) for the same reason {@link DrivableSession} and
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
 * is then what the model reads, as no built-in tool or context file adds a section to it.
 */
function workspacelessPrompt(systemPrompt: string): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", () => ({ systemPrompt }));
  };
}

/**
 * Pi decodes, shrinks and annotates the images of a prompt under the setting it applies to those a
 * tool returns. A run's files go as they are, like a later turn's history carries them; the setting
 * is back before the loop's first tool.
 */
function sendPromptImagesAsGiven(session: {
  settingsManager: { setImageAutoResize(enabled: boolean): void };
  subscribe(listener: (event: { type: string }) => void): () => void;
}): void {
  session.settingsManager.setImageAutoResize(false);
  const detach = session.subscribe(({ type }) => {
    if (type !== "agent_start") return;
    session.settingsManager.setImageAutoResize(true);
    detach();
  });
}

/** How many times Pi asks a provider again after a transient failure. */
const MODEL_RETRIES = 4;

/** How long a stopped session may take to go idle before it is released anyway. */
const SESSION_STOP_GRACE_MS = 10_000;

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

// ─── Run transcript ──────────────────────────────────────────────────

/**
 * Where `executeSession` writes: the run's event sink, and the run's result for the one thing a
 * transcript step does not carry whole (the accepted `output`, bounded in its step).
 */
export interface InternalSink {
  emit(event: RunEvent): Promise<EventReceipt | void>;
  /** The run's `output`, as the `output` tool accepted it. */
  recordOutput(data: unknown): void;
}

/** The history a run's session opens on: that of the runs it continues, from its newest summary on. */
function openingHistory(
  history: PiRunnerOptions["history"],
  model: PiModelConfig,
  {
    sdk,
    baseTokens,
    promptReturn,
    conversationReturn,
  }: {
    sdk: Pick<PiCodingAgentSdk, "estimateTokens" | "convertToLlm">;
    baseTokens: number;
    promptReturn: PromptReturn | undefined;
    conversationReturn: ConversationReturn | undefined;
  },
): TranscriptHistory {
  const { entries, host } = history ?? { entries: [], host: { byRunningModel: () => false } };
  const found = resolveSummaryCheckpoint(entries);
  const kept = found
    ? entries.slice(found.startIndex).flatMap((entry) => givenText(entry) ?? [])
    : [];
  return buildTranscriptHistory(
    entries,
    { api: model.api, provider: model.provider, model: model.id },
    {
      estimateTokens: sdk.estimateTokens,
      baseTokens,
      host,
      ...(found
        ? {
            checkpoint: {
              ...found,
              summaryTokens:
                piSummaryTokens(sdk, found.text) +
                (promptReturn?.summarized(found, kept) ?? conversationReturn?.opened() ?? 0),
            },
          }
        : {}),
    },
  );
}

/**
 * A compaction step's `first_kept_entry_id` is an id of Pi's in-memory session, which no reader
 * resolves: the step names the transcript entry behind it instead, `fallback` when none is known.
 * Without one, a later run that reads the step skips it and starts from the whole history.
 */
function anchoredStep(
  entry: TranscriptEntryBody,
  anchors: EntryAnchors | undefined,
  fallback: string | undefined,
): TranscriptEntryBody {
  if (entry.kind !== "step" || entry.type !== "compaction") return entry;
  const { first_kept_entry_id: piEntryId, ...data } = entry.data;
  const keptFrom = anchors?.keptFrom(piEntryId) ?? fallback;
  return { ...entry, data: { ...data, ...(keptFrom ? { kept_from_entry_id: keptFrom } : {}) } };
}

/**
 * The transcript driver of a run: each entry goes to the sink as an `appstrate.transcript.entry`,
 * the usage as an `appstrate.metric`, and the run's `stopSignal` is its requested stop. `anchors`
 * is told the id the sink stored each entry under, `onStored` the entry with it. `onSummary` is
 * waited for before the next request: it answers the tokens given back beside the summary.
 *
 * @internal
 */
export function driveRunTranscript(
  session: DrivableSession,
  sink: InternalSink,
  runId: string,
  options: Omit<TranscriptDriverOptions, "onEntry" | "onUsage" | "stopRequested"> & {
    stopSignal?: AbortSignal;
    anchors?: EntryAnchors;
    /** What the model reads of the task's entry. Default: its texts. */
    taskText?: string;
    /** The entry of a task recorded before the loop. */
    taskEntryId?: string;
    gauge?: ContextGauge;
    onStored?: (id: string, entry: TranscriptEntryBody) => void;
    onSummary?: (
      summary: { text: string; tokensAfter: number },
      stored: Promise<unknown>,
    ) => Promise<number>;
  } = {},
): TranscriptDriver {
  const {
    stopSignal,
    anchors,
    taskText,
    taskEntryId,
    gauge,
    onStored,
    onSummary,
    ...driverOptions
  } = options;
  return createTranscriptDriver(session, {
    ...driverOptions,
    stopRequested: () => stopSignal?.aborted === true,
    onEntry: async (entry, source) => {
      const anchored = anchoredStep(entry, anchors, taskEntryId);
      const summary = entry.kind === "step" && entry.type === "compaction" ? entry.data : undefined;
      // Before any wait: a call settled meanwhile measures the context anew.
      if (summary) gauge?.summarized(summary.tokens_after);
      if (source) gauge?.settled(source);
      const receipt = sink.emit(transcriptEntryEvent(runId, anchored));
      const stored = receipt.then((answer) => {
        if (answer?.entryId !== undefined) onStored?.(answer.entryId, anchored);
        return answer?.entryId;
      });
      const isTask = entry.kind === "message" && entry.role === "user";
      const message = source ?? (isTask ? taskText : undefined) ?? givenText(entry);
      if (message !== undefined) anchors?.stored(message, stored);
      if (summary && onSummary) {
        const { summary: text, tokens_after: tokensAfter } = summary;
        const tokens = await onSummary(
          { text: String(text), tokensAfter: Number(tokensAfter ?? 0) },
          stored,
        );
        gauge?.givenBack(tokens);
      }
      return stored;
    },
    onUsage: async ({ usage, cost }) => {
      await sink.emit(buildMetric({ timestamp: Date.now(), runId }, usage, cost));
    },
  });
}
