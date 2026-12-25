// SPDX-License-Identifier: Apache-2.0

/**
 * One chat turn: the shared loop (`PiRunner`) with a conversation's options. This file reads what
 * the turn is made of (the platform's tools, the attached files, the conversation's projection),
 * stores the loop's entries in the conversation as they settle, streams the message in progress
 * to its live channel, and says how the turn ended in its `turn_end` step.
 */

import {
  createAbortRace,
  createModelRequestMeter,
  loadPiCodingAgentSdk,
  piSessionId,
  PiRunner,
  PLATFORM_MODEL_TRANSPORT,
  resolveSummaryCheckpoint,
  settledWithin,
  type ExtensionFactory,
  type LoopEnding,
  type PiCodingAgentSdk,
} from "@appstrate/runner-pi";
import {
  CHAT_MAX_STEPS,
  CHAT_TOOL_STEP_BUDGET,
  CHAT_TURN_DEADLINE_MS,
} from "@appstrate/core/chat-turn-metadata";
import { applyOperationIndexPolicy, type ChatUsageRecord } from "@appstrate/core/chat-contract";
import type { InlineRunModel } from "@appstrate/core/start-run-client";
import type { ConversationLiveHost } from "@appstrate/core/module";
import {
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import {
  inlineUsageRecordOf,
  type ResolvedPiChatModelBinding,
} from "@appstrate/runner-pi/model-binding";
import {
  loadAttachmentImages,
  readPromptPdfs,
  type AttachmentImages,
  type ReadAttachment,
} from "@appstrate/runner-pi/attachment-inputs";
import { fileDelivery } from "@appstrate/runner-pi/file-input";
import { createTurnPdfInput } from "@appstrate/runner-pi/pdf-input";
import { logger } from "../logger.ts";
import { classifyClientTurnError, turnErrorLogIds, type ClientTurnError } from "../turn-error.ts";
import { buildPlatformMcpTools } from "./mcp-tools.ts";
import type { TurnSpaces } from "./turn-spaces.ts";
import type { PiChatSlot } from "./concurrency.ts";
import { createEntryAppender } from "./entry-appender.ts";
import { chatToolResponse } from "./tool-response.ts";
import { presentedCalls } from "./call-presentation.ts";
import { conversationHost, userModelText } from "./transcript-session.ts";
import { openTurnLargeResults } from "./large-results.ts";
import { summarizedSkills } from "./summarized-skills.ts";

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
    /** What the tools read and record of the conversation. */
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
  /** Test seam: the turn's time limit. Default `CHAT_TURN_DEADLINE_MS`. */
  deadlineMs?: number;
}

/** How a turn ended, for the route's follow-ups (the title, the log). */
export interface ChatTurnOutcome {
  finishReason: LoopEnding["finishReason"];
  /**
   * The text of the turn's last assistant message, or the agents' answers shown as they are when
   * the model wrote none, for a first turn's title.
   */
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

type RunnerSink = Parameters<PiRunner["run"]>[0]["eventSink"];
type Usage = Parameters<typeof inlineUsageRecordOf>[2];
type RunFailure = NonNullable<LoopEnding["error"]>;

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

const FILES = { hint: "Use an inline run to inspect the file.", log: logger };

/** Run one admitted chat turn to its end. Never rejects: a failure is recorded as entries. */
export async function runPiChat(input: PiChatInput): Promise<ChatTurnOutcome> {
  const startedAt = Date.now();
  const deadlineMs = input.deadlineMs ?? CHAT_TURN_DEADLINE_MS;
  const deadlineAt = startedAt + deadlineMs;
  const windDownGraceMs = input.windDownGraceMs ?? SESSION_ABORT_GRACE_MS;
  const { modelBinding, platformMcp, abortSignal, sink, prompt, chatSessionId } = input;
  const model = modelBinding.model;
  const largeResults = openTurnLargeResults({ orgId: input.orgId, userId: input.userId });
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
  // The entries are stored one after the other, in the order the turn hands them.
  const append = createEntryAppender(sink.append);

  // What the turn is made of is read under its stop and its deadline too.
  const turnAbort = new AbortController();
  const signal = turnAbort.signal;
  const forwardAbort = (): void => turnAbort.abort(abortSignal.reason);
  if (abortSignal.aborted) forwardAbort();
  else abortSignal.addEventListener("abort", forwardAbort, { once: true });
  const deadline = setTimeout(
    () => turnAbort.abort(new Error("chat turn deadline")),
    deadlineAt - Date.now(),
  );
  const abortRace = createAbortRace(signal, () => new Error("chat turn aborted"));

  let mcpTools: Awaited<ReturnType<typeof buildPlatformMcpTools>> | undefined;
  // Every model request of the turn, summaries and cache warms included: what the turn pays.
  const requests = createModelRequestMeter();
  let usage: Usage | undefined;
  let modelCalls = 0;
  let answerText = "";
  /** The agents' answers shown as they are, by the call that returned each. */
  const shownAnswers = new Map<string, string>();
  /** The run whose end a call returned, by the call. */
  const endedRuns = new Map<string, string>();
  let failure: ClientTurnError | undefined;
  let finishReason: ChatTurnOutcome["finishReason"] | undefined;

  /** The failure of a turn that threw; the provider's own words stay in the server log. */
  const describeFailure = (error: unknown): RunFailure => {
    failure = classifyClientTurnError(error, input.requestId);
    logger.error("Pi chat turn failed", {
      err: String(error),
      chatSessionId,
      ...turnErrorLogIds(input.requestId, failure),
      category: failure.category,
    });
    return {
      message: String(error),
      context: {
        error_category: failure.category,
        retryable: failure.retryable,
        ...(failure.reason ? { reason: failure.reason } : {}),
        ...(failure.requestId ? { request_id: failure.requestId } : {}),
      },
    };
  };
  const turnEnd = (ending: LoopEnding): Record<string, unknown> => {
    finishReason = ending.finishReason;
    if (ending.error && !failure) {
      failure = classifyClientTurnError(ending.error.message, input.requestId);
      logger.warn("chat turn failed on a model error", {
        ...turnErrorLogIds(input.requestId, failure),
        orgId: input.orgId,
        presetId: input.presetId,
        chatSessionId,
        category: failure.category,
        err: ending.error.message,
      });
    }
    if (finishReason === "deadline") {
      logger.warn("chat turn deadline reached", { chatSessionId, deadlineMs });
    }
    return {
      finish_reason: finishReason,
      model_id: input.presetId,
      model_label: input.modelLabel,
      ...(input.connectionLabel ? { connection_label: input.connectionLabel } : {}),
      step_count: ending.modelCalls,
      tool_step_budget: CHAT_TOOL_STEP_BUDGET,
      tool_step_budget_reached: ending.callLimitReached,
      ...(failure
        ? {
            error_category: failure.category,
            error_retryable: failure.retryable,
            ...(failure.reason ? { error_reason: failure.reason } : {}),
            ...(failure.requestId ? { request_id: failure.requestId } : {}),
          }
        : {}),
      ...(ending.context ? { context: ending.context } : {}),
    };
  };

  /** Every entry handed is stored before the turn ends: its end frees the conversation. */
  const endTurn = async (): Promise<void> => {
    await append.settled();
    // The turn's links go with it, and a tool still finishing past this point is refused one.
    largeResults.release();
    clearTimeout(deadline);
    abortSignal.removeEventListener("abort", forwardAbort);
    await sink.live?.close().catch(() => {});
  };

  /** Stores one entry of the loop, as the conversation shows it. */
  const store = async (entry: TranscriptEntryBody): Promise<number> => {
    if (entry.kind === "message" && entry.role === "assistant") {
      const text = entry.parts.flatMap((part) =>
        part.type === "text" && part.content ? [part.content] : [],
      );
      if (text.length) answerText = text.join("\n\n");
      // The stored message carries the key its pieces streamed under: it replaces them.
      const key = sink.live?.endMessage();
      const keyed = key ? { ...entry, message: key } : entry;
      try {
        // A promise until the platform says how its calls are shown: the message keeps its place.
        return await append(mcpTools ? presentedCalls(keyed, mcpTools.callPresentations) : keyed);
      } finally {
        // Stored or not: a failed write must not keep a bubble no entry will replace.
        if (key) sink.live?.settled(key);
      }
    }
    if (entry.kind === "message" && entry.role === "tool") {
      const callId = entry.parts[0]?.id;
      return append(entry, callId && endedRuns.get(callId));
    }
    if (entry.kind !== "step") return append(entry);
    switch (entry.type) {
      case "error": {
        const { message: _message, ...verdict } = entry.data;
        return append({ ...entry, data: verdict });
      }
      case "deadline":
        return append({ ...entry, data: { deadline_ms: deadlineMs } });
      case "reprompt":
        logger.info("chat turn step cap reached", {
          chatSessionId,
          stepCount: modelCalls,
          toolStepBudget: CHAT_TOOL_STEP_BUDGET,
        });
        return append(entry);
      case "turn_end":
        try {
          return await append(entry);
        } catch (err) {
          logger.warn("chat turn closing step failed", { err: String(err) });
          throw err;
        } finally {
          await endTurn();
        }
      default:
        return append(entry);
    }
  };

  const loopReady = (data: Record<string, unknown>): void => {
    const history = data.history as Record<string, unknown>;
    timings.projectionMs = (timings.projectionMs ?? 0) + Number(history.ms);
    timings.runtimeMs = Number(data.model_runtime_ms);
    timings.loaderMs = Number(data.resource_loader_ms);
    timings.sessionMs = Number(data.create_session_ms);
    timings.constructionMs = Date.now() - startedAt;
    logger.info("Pi chat session reconstructed", {
      chatSessionId,
      modelId: model.id,
      sourceEntryCount: history.entries,
      toolCallCount: history.tool_calls,
      toolResultCount: history.tool_results,
      contextTokens: history.context_tokens,
      summarized: history.summarized,
    });
  };

  const eventSink: RunnerSink = {
    async handle(event) {
      if (event.type === "appstrate.metric") {
        usage = event.usage as Usage;
        return;
      }
      const entry = event.entry as TranscriptEntryBody;
      // The conversation keeps neither: its instructions are each turn's, the timings are logged.
      if (entry.kind === "message" && entry.role === "system") return;
      if (entry.kind === "step" && entry.type === "runtime_ready") return loopReady(entry.data);
      return { entryId: String(await store(entry)) };
    },
    async finalize(result) {
      usage = result.usage;
    },
  };

  try {
    const delivery = fileDelivery(model);
    const pdfInput = createTurnPdfInput(model, delivery, FILES);
    // `allSettled`: an SDK import failure must not strand a handshake still in flight.
    const construction = Promise.allSettled([
      timed(
        (input.buildMcpTools ?? buildPlatformMcpTools)({
          ...platformMcp,
          ...(prompt.kind === "message" ? { userParts: prompt.parts } : {}),
          fileDelivery: delivery,
          pdfInput,
          largeResults,
          signal,
          turnBudget: {
            deadlineAt,
            stepCount: () => modelCalls,
            turn: { chatSessionId, turnId: input.turnId },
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
    if (toolsResult.status === "rejected") throw toolsResult.reason;
    const tools = (mcpTools = toolsResult.value);
    if (sdkResult.status === "rejected") throw sdkResult.reason;

    // The index policy applies to the MCP instructions alone: `input.system` carries org text an
    // agent named after the heading would otherwise truncate.
    const system = [
      input.system,
      ...(tools.instructions ? [applyOperationIndexPolicy(tools.instructions, model.api)] : []),
    ].join("\n\n");

    const projectionStartedAt = Date.now();
    const checkpoint = resolveSummaryCheckpoint(input.history, (entryId) =>
      logger.warn("chat summary ignored: its kept history is not before it", { entryId }),
    );
    const kept = input.history.slice(checkpoint?.startIndex ?? 0);
    const read = input.readAttachment;
    const images: AttachmentImages =
      delivery.image && read
        ? await abortRace.race(
            loadAttachmentImages(
              [...kept, prompt].filter(
                (entry): entry is UserEntry => entry.kind === "message" && entry.role === "user",
              ),
              (uri, maxBytes) => read(uri, { kind: "image", maxBytes, signal }),
              signal,
              logger,
            ),
          )
        : new Map();
    const pdfReceipts = await abortRace.race(
      readPromptPdfs(prompt.kind === "message" ? prompt.parts : [], pdfInput, read, signal, FILES),
    );
    const userText = { fileDelivery: delivery, sent: images };
    timings.projectionMs = Date.now() - projectionStartedAt;

    const countCalls: ExtensionFactory = (pi) => {
      pi.on("message_start", ({ message }) => {
        if (message.role === "assistant") modelCalls += 1;
      });
    };
    const { reasoning_level: thinkingLevel, temperature } = input.generation;
    const runner = new PiRunner({
      noWorkspace: true,
      model,
      modelName: input.modelName,
      ...(modelBinding.runtimeApiKey ? { apiKey: modelBinding.runtimeApiKey } : {}),
      systemPrompt: system,
      piPromptSections: true,
      task:
        prompt.kind === "message"
          ? userModelText(prompt, { ...userText, pdfReceipts }).join("\n\n")
          : String(prompt.data.text),
      taskEntryId: prompt.id,
      attachments: { images: [...(images.get(prompt.id)?.values() ?? [])] },
      history: {
        entries: input.history,
        host: conversationHost(input.history, {
          userText,
          ...(checkpoint ? { checkpoint } : {}),
          // An alias's earlier messages are read as the unknown model they are.
          ...(input.aliased
            ? {}
            : { running: { presetId: input.presetId, model: input.modelName } }),
        }),
      },
      ...(input.readsSkills
        ? {
            giveBack: ({ entries, checkpoint: found, ...room }) =>
              summarizedSkills(entries, found, { shown: input.systemSkills, ...room }),
          }
        : {}),
      sessionId: piSessionId(input.orgId, chatSessionId),
      extensionFactories: [
        ...tools.extensionFactories,
        ...(modelBinding.authMode === "proxy" ? [modelBinding.authExtension] : []),
        countCalls,
      ],
      wireExtensionFactories: [pdfInput.extension],
      toolBudget: largeResults.tokenBudget,
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(temperature != null ? { temperature } : {}),
      ...(modelBinding.windowAssumed ? { contextWindowAssumed: true as const } : {}),
      transport: PLATFORM_MODEL_TRANSPORT,
      ...(modelBinding.authMode === "oauth2"
        ? { modelRequests: modelBinding.requests }
        : modelBinding.dispatch
          ? { modelRequests: { fetch: modelBinding.dispatch } }
          : {}),
      requestMeter: requests,
      resizeToolImages: false,
      // One retry: a person watches the wait; a failure that repeats should surface fast.
      maxModelRetries: 1,
      maxModelCalls: CHAT_MAX_STEPS,
      onDeadline: "answer",
      stopGraceMs: windDownGraceMs,
      // The chat stores what the model received, up to the entry's own limit: a tool result over it
      // keeps the head of its text (`chatToolResponse`), which the next turns replay.
      toolResultByteLimit: TRANSCRIPT_ENTRY_BYTE_LIMIT,
      onDelta: (delta) => {
        timings.firstDeltaMs ??= Date.now() - startedAt;
        sink.live?.delta(delta);
      },
      toolCallStamp: (toolName) => (tools.lookupTools.has(toolName) ? { lookup: true } : undefined),
      toolResponse: (toolName, result, isError, toolCallId) => {
        tools.callPresentations.ended(toolCallId);
        const { endedRunId, shownAnswer, ...record } = chatToolResponse(toolName, result, isError);
        // Some models reuse a call's id: each response replaces what the previous one told.
        if (endedRunId) endedRuns.set(toolCallId, endedRunId);
        else endedRuns.delete(toolCallId);
        if (shownAnswer !== undefined) shownAnswers.set(toolCallId, shownAnswer);
        else shownAnswers.delete(toolCallId);
        return record;
      },
      // A call the loop left unended is announced by nobody: its message is stored as it stands.
      onLoopEnd: () => tools.callPresentations.close(),
      onFilesWithheld: (withheld) =>
        logger.warn("chat turn withheld files after a provider refusal", {
          orgId: input.orgId,
          presetId: input.presetId,
          chatSessionId,
          api: model.api,
          withheld,
        }),
      turnEnd,
      describeFailure,
      ...(input.createSession
        ? { createAgentSession: input.createSession as PiCodingAgentSdk["createAgentSession"] }
        : {}),
    });
    await runner.run({
      context: {
        runId: input.turnId,
        input: {},
        timeoutSeconds: Math.max(1, deadlineAt - Date.now()) / 1000,
      },
      eventSink,
      signal: abortSignal,
    });
  } catch (err) {
    // A turn the loop closed was stopped; one it never ran is closed here, the same way.
    if (finishReason === undefined) {
      const ending = abortSignal.aborted ? "cancelled" : signal.aborted ? "deadline" : "error";
      const error = ending === "error" ? describeFailure(err) : undefined;
      const step = (type: "error" | "deadline" | "turn_end", data: Record<string, unknown> = {}) =>
        store({
          kind: "step",
          type,
          level: type === "turn_end" ? "info" : type === "deadline" ? "warn" : "error",
          data,
        }).catch(() => {});
      if (ending === "error") await step("error", error?.context);
      if (ending === "deadline") await step("deadline");
      await step(
        "turn_end",
        turnEnd({
          finishReason: ending,
          ...(error ? { error } : {}),
          modelCalls: 0,
          callLimitReached: false,
        }),
      );
    }
  }

  const meterTurn = (): void => {
    if (!usage) return;
    const record = inlineUsageRecordOf(
      modelBinding,
      {
        orgId: input.orgId,
        userId: input.userId,
        chatSessionId,
        presetId: input.presetId,
      },
      usage,
      Date.now() - startedAt,
    );
    if (record) input.recordUsage(record);
  };
  // A stopped turn can close before its last request settles, which reports the usage it adds:
  // only the record waits for it. The loop has given it its grace already.
  if (await settledWithin(requests.settled(), 0)) meterTurn();
  else void requests.settled().then(meterTurn);
  logger.info("chat turn construction", {
    chatSessionId,
    mcpSurfaceCached: mcpTools?.surfaceCached ?? null,
    ...timings,
  });
  const closing = mcpTools?.close();
  if (closing && !(await settledWithin(closing, windDownGraceMs))) {
    logger.warn("Pi chat MCP close did not settle — tearing the turn down anyway", {
      chatSessionId,
      graceMs: windDownGraceMs,
    });
  }
  input.slot.release();
  return {
    finishReason: finishReason ?? "error",
    answerText: answerText || [...shownAnswers.values()].join("\n\n"),
  };
}
