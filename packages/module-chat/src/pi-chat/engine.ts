// SPDX-License-Identifier: Apache-2.0

/**
 * One chat turn on Pi. The conversation's transcript is rebuilt into a disposable Pi session
 * (`transcript-session.ts`), and the shared driver (`createTranscriptDriver`, the subscriber a run
 * uses too) records what the turn produces as transcript entries of the conversation, streaming
 * the message in progress to its live channel. The chat adds what is its own: the step cap and its
 * tool-free final step (a `reprompt` step of the same turn), the turn deadline, and the closing
 * `turn_end` step a reader draws the turn's footer from.
 */

import {
  createAbortRace,
  createModelRequestMeter,
  createPiSession,
  createTranscriptDriver,
  derivePiCompactionSettings,
  loadPiCodingAgentSdk,
  PLATFORM_MODEL_TRANSPORT,
  prepareRequestedThinkingLevel,
  routeModelRequests,
  settledWithin,
  type PiCodingAgentSdk,
  type PiSdkUsage,
  type TranscriptDriver,
} from "@appstrate/runner-pi";
import {
  CHAT_FINAL_STEP_SYSTEM_PROMPT,
  CHAT_TOOL_STEP_BUDGET,
  CHAT_TURN_DEADLINE_MS,
} from "@appstrate/core/chat-turn-metadata";
import type { ChatUsageRecord } from "@appstrate/core/chat-contract";
import type { InlineRunModel } from "@appstrate/core/start-run-client";
import type { ConversationLiveHost } from "@appstrate/core/module";
import {
  TRANSCRIPT_PART_BYTE_LIMIT,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import {
  DEFAULT_MODEL_REASONING_LEVEL,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";
import {
  inlineUsageRecordOf,
  type ResolvedPiChatModelBinding,
} from "@appstrate/runner-pi/model-binding";
import { applyOperationIndexPolicy } from "../operation-index.ts";
import { logger } from "../logger.ts";
import { classifyClientTurnError, turnErrorLogIds, type ClientTurnError } from "../turn-error.ts";
import { fileDelivery } from "../file-input.ts";
import { buildPlatformMcpTools, type TurnSpaces } from "./mcp-tools.ts";
import type { PiChatSlot } from "./concurrency.ts";
import { createStepCapController, type PiChatSession } from "./turn-control.ts";
import {
  ChatTurnDeadlineError,
  isChatTurnDeadline,
  resolveTurnClosure,
  type ChatTurnFinishReason,
} from "./pi-turn-closure.ts";
import { loadAttachmentImages, readPromptPdfs, type ReadAttachment } from "./attachment-inputs.ts";
import { createFileRefusal } from "./file-refusal.ts";
import { createEntryAppender } from "./entry-appender.ts";
import { createTurnPdfInput } from "./native-pdf.ts";
import { chatToolResponse } from "./tool-response.ts";
import { presentedCalls } from "./call-presentation.ts";
import {
  buildConversationHistory,
  piChatSessionId,
  piSummaryTokens,
  reconstructPiSession,
  resolveSummaryCheckpoint,
  userModelText,
} from "./transcript-session.ts";
import { PI_CHAT_AGENT_DIR, PI_CHAT_CWD } from "./resource-loader.ts";
import { openTurnLargeResults } from "./large-results.ts";
import {
  summarizedSkills,
  summarizedSkillsExtension,
  type SummarizedSkills,
} from "./summarized-skills.ts";

type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;

/** What a turn answers: a person's message, or the `reprompt` step telling it the ended runs. */
export type TurnPrompt = UserEntry | Extract<TranscriptEntry, { kind: "step" }>;

/** Where a turn's entries go: stored in order, the message in progress streamed. */
export interface ChatTurnSink {
  /**
   * Store one entry of the turn after every one handed before it; resolves with its position.
   * `endedRunId`: the run whose end the entry tells, the response of a call that returned it ended.
   */
  append(entry: TranscriptEntryBody, endedRunId?: string): Promise<number>;
  live?: ConversationLiveHost;
}

export interface PiChatInput {
  /** Capacity reserved by the route before it stored the user entry; released when the turn ends. */
  slot: PiChatSlot;
  /** Resolved Pi model, authentication transport and metering ownership. */
  modelBinding: ResolvedPiChatModelBinding;
  /** Appstrate preset id (org model row id) — stored as `llm_usage.model`. */
  presetId: string;
  /** The model's display name, frozen on the turn. */
  modelLabel: string;
  /** Name of the model connection that serves the turn; absent when unnamed. */
  connectionLabel?: string;
  orgId: string;
  userId: string;
  chatSessionId: string;
  /** The turn's id: what its entries, and the runs its calls launch, are recorded under. */
  turnId: string;
  /** The model's name its assistant messages record (`model`): the provider's id, an alias's own. */
  modelName: string;
  /** The preset is an alias: its backing may have been repointed since an earlier turn. */
  aliased?: boolean;
  /** The chat request's `Request-Id`. */
  requestId?: string;
  history: readonly TranscriptEntry[];
  prompt: TurnPrompt;
  sink: ChatTurnSink;
  /** Read an explicitly attached file under this turn's file permissions and byte cap. */
  readAttachment?: ReadAttachment;
  /** Base system persona (+ caller context) — MCP instructions are appended here. */
  system: string;
  /** The packages whose `SKILL.md` `system` shows. */
  systemSkills: ReadonlySet<string>;
  /** Whether the turn may load a skill. */
  readsSkills: boolean;
  generation: ModelGenerationSettings;
  /** The platform MCP server the turn's tools come from. */
  platformMcp: {
    url: string;
    /** The spaces a call may name, and the record of those the conversation touched. */
    organization: TurnSpaces;
    headers: Record<string, string>;
    fetch?: typeof fetch;
    surfaceKey?: string;
    /** The model the turn's inline runs launch on — see `BuildPlatformMcpToolsOptions`. */
    inlineRunModel?: InlineRunModel;
    /** `search` lists drafts too — see `BuildPlatformMcpToolsOptions`. */
    skillDrafts?: boolean;
  };
  /** Aborts when the turn is explicitly stopped. */
  abortSignal: AbortSignal;
  /** Persist one metered `llm_usage` row for the turn (fire-and-forget). */
  recordUsage: (record: Omit<ChatUsageRecord, "credentialId">) => void;
  /** Test seam: a session that misbehaves (an abort that never settles). */
  createSession?: (
    options: Parameters<PiCodingAgentSdk["createAgentSession"]>[0],
  ) => Promise<{ session: unknown }>;
  /** Test seam: wraps the MCP builder to hold a `close()` that never settles. */
  buildMcpTools?: typeof buildPlatformMcpTools;
  /** Grace given to the session's and the MCP client's wind-down. Default 5 s. */
  windDownGraceMs?: number;
}

/** How a turn ended, for the route's follow-ups (the title, the log). */
export interface ChatTurnOutcome {
  finishReason: ChatTurnFinishReason;
  /** The text of the turn's last assistant message, for a first turn's title. */
  answerText: string;
}

/** Per-turn construction timings in ms, logged once (`null`: the phase was never reached). */
interface TurnConstructionTimings {
  mcpHandshakeMs: number | null;
  sdkLoadMs: number | null;
  projectionMs: number | null;
  runtimeMs: number | null;
  loaderMs: number | null;
  sessionMs: number | null;
  constructionMs: number | null;
  firstDeltaMs: number | null;
}

function timed<T>(work: Promise<T>, record: (ms: number) => void): Promise<T> {
  const t0 = Date.now();
  return work.finally(() => record(Date.now() - t0));
}

/**
 * Grace given to a Pi session's or MCP client's wind-down before the turn tears down without it.
 * A healthy wind-down is one aborted request plus a microtask; one that never settles would hold
 * the concurrency slot for the life of the process.
 */
const SESSION_ABORT_GRACE_MS = 5_000;

interface PiMessageLike {
  role?: string;
  content?: unknown;
  stopReason?: string;
  usage?: PiSdkUsage;
}

function firstText(message: PiMessageLike | undefined): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const block = content.find(
    (part): part is { type: "text"; text: string } =>
      typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text",
  );
  return block?.text ?? "";
}

/** Run one admitted chat turn to its end. Never rejects: a failure is recorded as entries. */
export async function runPiChat(input: PiChatInput): Promise<ChatTurnOutcome> {
  const startedAt = Date.now();
  const windDownGraceMs = input.windDownGraceMs ?? SESSION_ABORT_GRACE_MS;
  const { modelBinding, platformMcp, abortSignal, sink, prompt } = input;
  const model = modelBinding.model;
  const knownWindow =
    !modelBinding.windowAssumed && Number.isInteger(model.contextWindow) && model.contextWindow > 0;
  const largeResults = openTurnLargeResults(
    { orgId: input.orgId, userId: input.userId },
    knownWindow
      ? { budget: { contextWindowTokens: model.contextWindow, reserveTokens: model.maxTokens } }
      : {},
  );
  const timings: TurnConstructionTimings = {
    mcpHandshakeMs: null,
    sdkLoadMs: null,
    projectionMs: null,
    runtimeMs: null,
    loaderMs: null,
    sessionMs: null,
    constructionMs: null,
    firstDeltaMs: null,
  };
  const fileRefusal = createFileRefusal(model.api);

  // The conversation as the next turn reads it, this turn's entries added as they are stored.
  const transcript: TranscriptEntry[] = [...input.history, prompt];
  // The entries are stored one after the other, in the order the turn hands them.
  const append = createEntryAppender(async (entry, endedRunId) => {
    const position = await sink.append(entry, endedRunId);
    transcript.push({ ...entry, id: String(position), turn_id: input.turnId });
    return position;
  });
  const recordStep = (
    type: Extract<TranscriptEntryBody, { kind: "step" }>["type"],
    level: Extract<TranscriptEntryBody, { kind: "step" }>["level"],
    data: Record<string, unknown>,
  ): Promise<number> => append({ kind: "step", type, level, data });

  // Deadline and explicit stop make one abort; the deadline tags its reason (`resolveTurnClosure`).
  const turnAbort = new AbortController();
  const forwardAbort = (): void => turnAbort.abort(abortSignal.reason);
  if (abortSignal.aborted) turnAbort.abort(abortSignal.reason);
  else abortSignal.addEventListener("abort", forwardAbort, { once: true });
  const turnDeadlineAt = startedAt + CHAT_TURN_DEADLINE_MS;
  const deadline = setTimeout(
    () => turnAbort.abort(new ChatTurnDeadlineError(CHAT_TURN_DEADLINE_MS)),
    Math.max(0, turnDeadlineAt - Date.now()),
  );
  // Armed before construction: a wedged handshake or SDK import still observes the stop.
  const abortRace = createAbortRace(turnAbort.signal, () => new Error("chat turn aborted"));

  let mcpTools: Awaited<ReturnType<typeof buildPlatformMcpTools>> | undefined;
  // Every model request of the turn, summaries and cache warms included: what the turn pays.
  const requests = createModelRequestMeter();
  let piSession: PiChatSession | undefined;
  let driver: TranscriptDriver | undefined;
  let stepCap: ReturnType<typeof createStepCapController> | undefined;
  // Set once the turn closes: a Pi event arriving later records nothing after `turn_end`.
  let closed = false;
  let contextMeasure:
    | { window: number; compactAt: number; windowAssumed?: true; tokens: (u: PiSdkUsage) => number }
    | undefined;
  let lastSettledUsage: PiSdkUsage | undefined;
  let afterCompaction: number | undefined;
  let answerText = "";
  let failure: { error: unknown } | undefined;

  try {
    const buildMcpTools = input.buildMcpTools ?? buildPlatformMcpTools;
    const delivery = fileDelivery(model);
    const pdfInput = createTurnPdfInput(model, delivery);
    let modelCalls = (): number => 0;
    // `allSettled`: an SDK import failure must not strand a handshake still in flight.
    const construction = Promise.allSettled([
      timed(
        buildMcpTools({
          ...platformMcp,
          fileDelivery: delivery,
          pdfInput,
          largeResults,
          signal: turnAbort.signal,
          turnBudget: {
            deadlineAt: turnDeadlineAt,
            stepCount: () => modelCalls(),
            turn: { chatSessionId: input.chatSessionId, turnId: input.turnId },
          },
        }),
        (ms) => (timings.mcpHandshakeMs = ms),
      ),
      timed(loadPiCodingAgentSdk(), (ms) => (timings.sdkLoadMs = ms)),
    ]);
    // An abort winning the race leaves a client the handshake may still open: closed here.
    let abandoned = false;
    void construction.then(([tools]) => {
      if (abandoned && tools.status === "fulfilled") void tools.value.close().catch(() => {});
    });
    let settled: Awaited<typeof construction>;
    try {
      settled = await abortRace.race(construction);
    } catch (err) {
      abandoned = true;
      throw err;
    }
    const [toolsResult, sdkResult] = settled;
    if (toolsResult.status === "fulfilled") mcpTools = toolsResult.value;
    if (toolsResult.status === "rejected") throw toolsResult.reason;
    if (sdkResult.status === "rejected") throw sdkResult.reason;
    const sdk = sdkResult.value;
    const tools = toolsResult.value;
    const { estimateTokens, SessionManager } = sdk;

    // The rebuilt session holds no system message: folding system messages into the leading
    // prompt keeps the prompt in its place on every turn.
    const piModel = {
      ...model,
      compat: { ...model.compat, supportsMidConvoSystemMessages: false },
    };
    const sizing = derivePiCompactionSettings(piModel);
    contextMeasure = {
      window: sizing.contextWindow,
      compactAt: sizing.contextWindow - sizing.compaction.reserveTokens,
      tokens: sdk.calculateContextTokens,
      ...(modelBinding.windowAssumed ? { windowAssumed: true as const } : {}),
    };
    const {
      model: sessionModel,
      thinkingLevel,
      thinkingBudgets,
    } = prepareRequestedThinkingLevel(
      piModel,
      input.generation.reasoning_level ?? DEFAULT_MODEL_REASONING_LEVEL,
    );

    // The index policy applies to the MCP instructions alone: `input.system` carries org text an
    // agent named after the heading would otherwise truncate.
    const mcpInstructions = tools.instructions
      ? applyOperationIndexPolicy(tools.instructions, model.api)
      : undefined;
    const system = mcpInstructions ? `${input.system}\n\n${mcpInstructions}` : input.system;

    const projectionStartedAt = Date.now();
    const read = input.readAttachment;
    const signal = turnAbort.signal;
    const baseTokens = estimateTokens({
      role: "user",
      content: [{ type: "text", text: system }],
      timestamp: 0,
    });
    const { compactAt } = contextMeasure;
    // The newest summary on the transcript, and the skills given back beside it.
    const summarized = () => {
      const found = resolveSummaryCheckpoint(transcript);
      if (!found) return undefined;
      const summaryTokens = piSummaryTokens(sdk, found.text);
      // Pi counts no system prompt in a summary it makes before the turn's first request.
      const carried = Math.max(
        found.tokensAfter,
        baseTokens + summaryTokens + sizing.compaction.keepRecentTokens,
      );
      const skills = input.readsSkills
        ? summarizedSkills(transcript, found, {
            shown: input.systemSkills,
            room: compactAt - carried,
            estimateTokens,
          })
        : undefined;
      return {
        checkpoint: { ...found, summaryTokens: summaryTokens + (skills?.tokens ?? 0) },
        skills,
      };
    };
    const replayed = summarized();
    const checkpoint = replayed?.checkpoint;
    let givenBack: Promise<SummarizedSkills | undefined> = Promise.resolve(replayed?.skills);
    const userEntries = [
      ...input.history
        .slice(checkpoint?.startIndex ?? 0)
        .filter((entry): entry is UserEntry => entry.kind === "message" && entry.role === "user"),
      ...(prompt.kind === "message" ? [prompt] : []),
    ];
    const images =
      delivery.image && read
        ? await abortRace.race(
            loadAttachmentImages(
              userEntries,
              (uri, maxBytes) => read(uri, { kind: "image", maxBytes, signal }),
              signal,
            ),
          )
        : new Map();
    const pdfReceipts = await abortRace.race(
      readPromptPdfs(prompt.kind === "message" ? prompt.parts : [], pdfInput, read, signal),
    );
    const historyModel = {
      api: sessionModel.api,
      provider: sessionModel.provider,
      model: sessionModel.id,
    };
    const projected = buildConversationHistory(input.history, historyModel, {
      estimateTokens,
      baseTokens,
      userText: { fileDelivery: delivery, sent: images },
      ...(checkpoint ? { checkpoint } : {}),
      // An alias's earlier messages are read as the unknown model they are (see `BuildHistoryOptions`).
      ...(input.aliased ? {} : { running: { presetId: input.presetId, model: input.modelName } }),
    });
    const promptText =
      prompt.kind === "message"
        ? userModelText(prompt, { fileDelivery: delivery, sent: images, pdfReceipts }).join("\n\n")
        : String(prompt.data.text);
    const promptImages = [...(images.get(prompt.id)?.values() ?? [])];
    const reconstruction = reconstructPiSession(
      SessionManager,
      projected,
      piChatSessionId(input.orgId, input.chatSessionId),
    );
    const sessionManager = reconstruction.session;
    timings.projectionMs = Date.now() - projectionStartedAt;
    logger.info("Pi chat session reconstructed", {
      chatSessionId: input.chatSessionId,
      modelId: sessionModel.id,
      sourceEntryCount: projected.sourceEntryCount,
      toolCallCount: projected.toolCallCount,
      toolResultCount: projected.toolResultCount,
      contextTokens: projected.contextTokens,
      summarized: projected.summary !== undefined,
    });

    const runtimeStartedAt = Date.now();
    const session = await createPiSession({
      sdk,
      cwd: PI_CHAT_CWD,
      agentDir: PI_CHAT_AGENT_DIR,
      model: sessionModel,
      thinkingLevel,
      thinkingBudgets,
      systemPrompt: system,
      credentials: "memory",
      apiKey: modelBinding.runtimeApiKey,
      extensionFactories: [
        ...tools.extensionFactories,
        ...(modelBinding.authMode === "proxy" ? [modelBinding.authExtension] : []),
        summarizedSkillsExtension(() => givenBack),
      ],
      ...(input.generation.temperature != null
        ? { temperature: input.generation.temperature }
        : {}),
      // Last: the file refusal judges and edits the payload exactly as it goes on the wire.
      wireExtensionFactories: [pdfInput.extension, fileRefusal.extension],
      sessionManager,
      compaction: sizing.compaction,
      // One retry: a person watches the wait; a failure that repeats should surface fast.
      retry: { enabled: true, maxRetries: 1 },
      transport: PLATFORM_MODEL_TRANSPORT,
      autoResizeImages: false,
      builtinTools: false,
      onModelRuntime: (modelRuntime) => {
        if (modelBinding.authMode === "oauth2") {
          routeModelRequests(modelRuntime, modelBinding.requests);
        } else if (modelBinding.dispatch) {
          routeModelRequests(modelRuntime, { fetch: modelBinding.dispatch });
        }
      },
      requestMeter: requests,
      step: async (step, work) => {
        const stepStartedAt = Date.now();
        const done = await abortRace.race(
          step === "resourceLoader" ? timed(work, (ms) => (timings.loaderMs = ms)) : work,
        );
        if (step === "credential") timings.runtimeMs = Date.now() - runtimeStartedAt;
        if (step === "session") timings.sessionMs = Date.now() - stepStartedAt;
        return done;
      },
      createAgentSession: input.createSession,
    });
    const typedSession = session as unknown as PiChatSession;
    piSession = typedSession;

    // Each Pi message of this turn, by object, to the position its entry gets: a summary's kept
    // history may start on one of them.
    const positions = new WeakMap<object, Promise<number>>();
    let repromptPosition: Promise<number> | undefined;
    const keptFromPosition = async (piEntryId: unknown): Promise<number> => {
      if (typeof piEntryId === "string") {
        const stored = reconstruction.origins.get(piEntryId);
        if (stored) return Number(stored);
        const piEntry = (
          sessionManager as unknown as {
            getEntry(id: string): { type?: string; message?: PiMessageLike } | undefined;
          }
        ).getEntry(piEntryId);
        const message = piEntry?.message;
        if (message) {
          const own = positions.get(message);
          if (own) return own;
          const reprompt =
            message.role === "user" && firstText(message) === CHAT_FINAL_STEP_SYSTEM_PROMPT;
          if (reprompt && repromptPosition) return repromptPosition;
        }
      }
      return Number(prompt.id);
    };

    const lookupTools = mcpTools?.lookupTools;
    const callPresentations = mcpTools?.callPresentations;
    const endedRuns = new Map<string, string>();
    driver = createTranscriptDriver(typedSession, {
      // A proxied turn requests the platform's model entry by its id: the entries name the model.
      model: input.modelName,
      contextWindow: {
        tokens: sizing.contextWindow,
        ...(modelBinding.windowAssumed ? { assumed: true } : {}),
      },
      // The chat stores what the model received, up to the transcript's part limit: a tool result
      // over it keeps the head of its text (`chatToolResponse`), which the next turns replay.
      toolResultByteLimit: TRANSCRIPT_PART_BYTE_LIMIT,
      onEntry: async (entry, source) => {
        if (closed) return;
        let body: TranscriptEntryBody | Promise<TranscriptEntryBody> = entry;
        let key: string | undefined;
        if (entry.kind === "step" && entry.type === "error") {
          // The provider's own words stay in the server log: the reader gets the verdict.
          const { message: _message, ...verdict } = entry.data;
          body = { ...entry, data: verdict };
        }
        if (entry.kind === "step" && entry.type === "compaction") {
          // Before the await: a call settling meanwhile supersedes this estimate.
          afterCompaction =
            typeof entry.data.tokens_after === "number" && entry.data.tokens_after > 0
              ? entry.data.tokens_after
              : undefined;
          // Handed as a promise: its place in the turn is taken now, whatever the anchor's wait.
          body = keptFromPosition(entry.data.first_kept_entry_id).then((keptFrom) => ({
            ...entry,
            data: { ...entry.data, kept_from_entry_id: String(keptFrom) },
          }));
        }
        const message = source as PiMessageLike | undefined;
        if (entry.kind === "message" && entry.role === "assistant" && message) {
          if (message.stopReason !== "error" && message.stopReason !== "aborted") {
            lastSettledUsage = message.usage;
            afterCompaction = undefined;
          }
          const text = entry.parts.flatMap((part) => (part.type === "text" ? [part.content] : []));
          if (text.length) answerText = text.join("\n\n");
        }
        if (entry.kind === "message" && entry.role === "assistant") {
          // The stored message carries the key its pieces streamed under: it replaces them.
          key = sink.live?.endMessage();
          const keyed = key ? { ...entry, message: key } : entry;
          // A promise until the platform says how its calls are shown: the message keeps its place.
          body = callPresentations ? presentedCalls(keyed, callPresentations) : keyed;
        }
        const callId =
          entry.kind === "message" && entry.role === "tool" ? entry.parts[0]?.id : undefined;
        const stored = append(body, callId && endedRuns.get(callId));
        if (source) positions.set(source, stored);
        if (entry.kind === "step" && entry.type === "compaction") {
          // Set before Pi's next request, which waits for it; a failed store is thrown below.
          givenBack = stored.then(
            () => summarized()?.skills,
            () => undefined,
          );
          const skills = await givenBack;
          // Pi's estimate reads its session, where they are not.
          if (skills && afterCompaction !== undefined) afterCompaction += skills.tokens;
        }
        try {
          await stored;
        } finally {
          // The message leaves the live channel stored or not: a failed write must not keep a
          // bubble no entry will replace.
          if (key) sink.live?.settled(key);
        }
      },
      onDelta: (delta) => {
        if (closed) return;
        timings.firstDeltaMs ??= Date.now() - startedAt;
        sink.live?.delta(delta);
      },
      stopRequested: () => turnAbort.signal.aborted,
      toolCallStamp: (toolName) => (lookupTools?.has(toolName) ? { lookup: true } : undefined),
      toolResponse: (toolName, result, isError, toolCallId) => {
        callPresentations?.ended(toolCallId);
        const { endedRunId, ...record } = chatToolResponse(toolName, result, isError);
        // Some models reuse a call's id: each response replaces what the previous one told.
        if (endedRunId) endedRuns.set(toolCallId, endedRunId);
        else endedRuns.delete(toolCallId);
        return record;
      },
      requests,
      ...(modelBinding.metering.kind === "inline" ? { cost: modelBinding.metering.cost } : {}),
    });
    modelCalls = driver.modelCalls;
    const turnDriver = driver;

    // Reserve the last model call for a tool-free answer.
    stepCap = createStepCapController({ modelCallCount: () => turnDriver.modelCalls() });
    stepCap.attach(typedSession);

    timings.constructionMs = Date.now() - startedAt;
    try {
      // A message starting with "/" is prose, never a Pi command.
      await abortRace.race(
        typedSession.prompt(promptText, {
          expandPromptTemplates: false,
          ...(promptImages.length > 0 ? { images: promptImages } : {}),
        }),
      );
      if (stepCap.fired()) {
        logger.info("chat turn step cap reached", {
          chatSessionId: input.chatSessionId,
          stepCount: turnDriver.modelCalls(),
          toolStepBudget: CHAT_TOOL_STEP_BUDGET,
        });
        repromptPosition = recordStep("reprompt", "info", {
          text: CHAT_FINAL_STEP_SYSTEM_PROMPT,
          reason: "tool_step_budget",
        });
        await abortRace.race(stepCap.runFinalStep(typedSession));
      }
    } catch (err) {
      // Bounded: `AgentSession.abort()` waits for idle with no timeout of its own, and a call
      // that never observes the abort would otherwise hold the slot forever.
      const winding = typedSession.abort?.();
      if (winding && !(await settledWithin(winding, windDownGraceMs))) {
        logger.warn("Pi chat session abort did not settle — tearing the turn down anyway", {
          chatSessionId: input.chatSessionId,
          graceMs: windDownGraceMs,
        });
      }
      if (!turnAbort.signal.aborted) throw err;
    }
  } catch (err) {
    if (!turnAbort.signal.aborted) failure = { error: err };
  }

  // Closing: what the driver recorded is settled first, then the turn's own closing steps.
  let finishReason: ChatTurnFinishReason;
  try {
    // A call the loop left unended is announced by nobody: its message is stored as it stands.
    mcpTools?.callPresentations.close();
    await driver?.settle();
    closed = true;
    // The session is never reused: a cache warm it would send later is a call no record covers.
    piSession?.dispose?.();
    const aborted = turnAbort.signal.aborted;
    const terminal = driver?.terminalError();
    finishReason = failure || terminal ? "error" : "stop";
    let clientError: ClientTurnError | undefined;
    if (failure) {
      clientError = classifyClientTurnError(failure.error, input.requestId);
      logger.error("Pi chat turn failed", {
        err: String(failure.error),
        chatSessionId: input.chatSessionId,
        ...turnErrorLogIds(input.requestId, clientError),
        category: clientError.category,
      });
      await recordStep("error", "error", {
        error_category: clientError.category,
        retryable: clientError.retryable,
        ...(clientError.reason ? { reason: clientError.reason } : {}),
        ...(clientError.requestId ? { request_id: clientError.requestId } : {}),
      }).catch(() => {});
    } else if (terminal) {
      // A replay refused the same way leaves the first failure as the turn's error.
      const cause = fileRefusal.originalError() ?? terminal.message;
      clientError = classifyClientTurnError(cause, input.requestId);
      logger.warn("chat turn failed on a model error", {
        ...turnErrorLogIds(input.requestId, clientError),
        orgId: input.orgId,
        presetId: input.presetId,
        chatSessionId: input.chatSessionId,
        category: clientError.category,
        err: cause,
      });
    }
    const closure = resolveTurnClosure({
      aborted,
      abortReason: turnAbort.signal.reason,
      finishReason,
    });
    // The turn's `turn_end` and its outcome say the same: a stop is `cancelled`, not the step's
    // reason. The deadline is no stop: a turn it cuts closes as the closure says, on its error
    // when it had one.
    finishReason =
      aborted && !isChatTurnDeadline(turnAbort.signal.reason) ? "cancelled" : closure.finishReason;
    if (closure.deadlineReached) {
      logger.warn("chat turn deadline reached", {
        chatSessionId: input.chatSessionId,
        deadlineMs: CHAT_TURN_DEADLINE_MS,
      });
      await recordStep("deadline", "warn", {
        deadline_ms: CHAT_TURN_DEADLINE_MS,
      }).catch(() => {});
    }
    const contextTokens =
      contextMeasure &&
      (afterCompaction ?? (lastSettledUsage ? contextMeasure.tokens(lastSettledUsage) : 0));
    await recordStep("turn_end", "info", {
      finish_reason: finishReason,
      model_id: input.presetId,
      model_label: input.modelLabel,
      ...(input.connectionLabel ? { connection_label: input.connectionLabel } : {}),
      step_count: driver?.modelCalls() ?? 0,
      tool_step_budget: CHAT_TOOL_STEP_BUDGET,
      tool_step_budget_reached: stepCap?.fired() ?? false,
      ...(clientError
        ? {
            error_category: clientError.category,
            error_retryable: clientError.retryable,
            ...(clientError.reason ? { error_reason: clientError.reason } : {}),
            ...(clientError.requestId ? { request_id: clientError.requestId } : {}),
          }
        : {}),
      ...(contextMeasure && contextTokens
        ? {
            context: {
              tokens: contextTokens,
              window: contextMeasure.window,
              compact_at: contextMeasure.compactAt,
              ...(contextMeasure.windowAssumed ? { window_assumed: true } : {}),
            },
          }
        : {}),
    }).catch((err: unknown) => {
      logger.warn("chat turn closing step failed", { err: String(err) });
    });
  } finally {
    // Every entry handed is stored before the turn ends, a closing that threw included: its end
    // frees the conversation, and the next turn would read a history without them.
    await append.settled();
    // The turn is over: its links go, and a tool still finishing past this point is refused one.
    largeResults.release();
    clearTimeout(deadline);
    abortSignal.removeEventListener("abort", forwardAbort);
    await sink.live?.close().catch(() => {});
  }
  if (driver) {
    const metered = driver;
    const meterTurn = (): void => {
      const record = inlineUsageRecordOf(
        modelBinding,
        {
          orgId: input.orgId,
          userId: input.userId,
          chatSessionId: input.chatSessionId,
          presetId: input.presetId,
        },
        metered.usage(),
        Date.now() - startedAt,
      );
      if (record) input.recordUsage(record);
    };
    // A stopped turn can close before its last request settles: only the record waits for it.
    if (await settledWithin(requests.settled(), windDownGraceMs)) meterTurn();
    else void requests.settled().then(meterTurn);
  }
  const withheld = fileRefusal.withheldKinds();
  if (withheld.length) {
    logger.warn("chat turn withheld files after a provider refusal", {
      orgId: input.orgId,
      presetId: input.presetId,
      chatSessionId: input.chatSessionId,
      api: model.api,
      withheld,
    });
  }
  logger.info("chat turn construction", {
    chatSessionId: input.chatSessionId,
    mcpSurfaceCached: mcpTools?.surfaceCached ?? null,
    ...timings,
  });
  const closing = mcpTools?.close();
  if (closing && !(await settledWithin(closing, windDownGraceMs))) {
    logger.warn("Pi chat MCP close did not settle — tearing the turn down anyway", {
      chatSessionId: input.chatSessionId,
      graceMs: windDownGraceMs,
    });
  }
  input.slot.release();
  return { finishReason, answerText };
}
