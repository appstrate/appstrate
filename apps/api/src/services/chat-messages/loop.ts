// SPDX-License-Identifier: Apache-2.0

/**
 * The loop of one chat message: the shared one (`PiRunner`) with a conversation's options. This file
 * reads what the message is made of (the platform's tools, the attached files, the conversation's
 * projection), hands the loop's entries to its sink as they settle, streams what is being written to
 * the conversation's live channel, and says how the message ended in its `turn_end` step.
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
  untilAborted,
  type ExtensionFactory,
  type LoopEnding,
  type PiCodingAgentSdk,
} from "@appstrate/runner-pi";
import {
  CHAT_MAX_STEPS,
  CHAT_TOOL_STEP_BUDGET,
  CHAT_TURN_DEADLINE_MS,
} from "@appstrate/core/chat-turn-metadata";
import { applyOperationIndexPolicy } from "../../lib/operation-index.ts";
import type { ClientTool } from "@appstrate/core/client-tools";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import {
  platformPartOf,
  platformPartText,
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { renderAppstrateManual } from "@appstrate/afps-runtime/bundle";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { RunError, TokenUsage } from "@appstrate/afps-runtime/runner";
import type { ResolvedPiChatModelBinding } from "@appstrate/runner-pi/model-binding";
import {
  loadAttachmentImages,
  readPromptPdfs,
  type ReadAttachment,
} from "@appstrate/runner-pi/attachment-inputs";
import { fileDelivery } from "@appstrate/runner-pi/file-input";
import { largeResults, type LargeResultOwner } from "@appstrate/runner-pi/large-result";
import { createTurnPdfInput } from "@appstrate/runner-pi/pdf-input";
import { logger } from "../../lib/logger.ts";
import {
  classifyClientTurnError,
  turnErrorLogIds,
  type ClientTurnError,
} from "@appstrate/shared-types/chat/turn-error";
import {
  openMessageTools,
  type MessageToolsAccess,
  type OpenedMessageTools,
} from "./open-tools.ts";
import { createEntryAppender } from "./entry-appender.ts";
import { chatToolResponse } from "./tool-response.ts";
import { presentedCalls } from "./call-presentation.ts";
import { conversationHost, userModelText } from "./history.ts";
import { afterSummary } from "./after-summary.ts";
import { answeredBy, turnEndStep } from "./turn-end.ts";
import type { TranscriptStep } from "../state/transcript.ts";
import { RequiredIntegrationUnavailableError } from "../run-loop/tool-sources/index.ts";
import type { TranscriptLiveHost } from "../transcript-live.ts";

type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;

/** What is answered: a person's message, or the `reprompt` step telling the ended runs. */
export type TurnPrompt = UserEntry | Extract<TranscriptEntry, { kind: "step" }>;

/** How a message ended, for its run: the closing step, and what it used up to there. */
export interface MessageEnding {
  finishReason: LoopEnding["finishReason"];
  /** The conversation's last entry of the message, stored as its run ends. */
  step: TranscriptStep;
  error?: RunError;
  usage?: TokenUsage;
  cost?: number;
}

/** Where a message's entries go: stored in order, what is being written streamed. */
export interface MessageSink {
  /**
   * Store one entry of the turn after every one handed before it; resolves with its position.
   * `endedRunId`: the run whose end the entry tells, the response of a call that returned it ended.
   */
  append(entry: TranscriptEntryBody, endedRunId?: string): Promise<number>;
  /** What the loop has used so far, after each model request. */
  metric?(event: RunEvent): void;
  /** Ends the message's run; every entry handed before is stored. */
  end(ending: MessageEnding): Promise<void>;
  live?: TranscriptLiveHost;
}

export interface MessageLoopInput {
  /** Resolved Pi model, authentication transport and metering ownership. */
  modelBinding: ResolvedPiChatModelBinding;
  /** Appstrate preset id (org model row id). */
  presetId: string;
  /** The model's display name, frozen on the turn. */
  modelLabel: string;
  /** Name of the model connection that serves the turn; absent when unnamed. */
  connectionLabel?: string;
  orgId: string;
  userId: string;
  chatSessionId: string;
  /** The message's run: what its entries, and the runs its calls launch, are recorded under. */
  runId: string;
  /** The model's name its assistant messages record (`model`): the provider's id, an alias's own. */
  modelName: string;
  /** The preset is an alias: its backing may have been repointed since an earlier turn. */
  aliased?: boolean;
  /** The chat request's `Request-Id`. */
  requestId?: string;
  history: readonly TranscriptEntry[];
  prompt: TurnPrompt;
  sink: MessageSink;
  /** Read an explicitly attached file under this turn's file permissions and byte cap. */
  readAttachment: ReadAttachment;
  /** The system prompt (`systemPrompt`); the manual of the platform's tools is appended here. */
  system: string;
  /** The packages whose `SKILL.md` the system prompt or the platform's sections show. */
  shownSkills: ReadonlySet<string>;
  /** Whether the turn may load a skill. */
  readsSkills: boolean;
  generation: ModelGenerationSettings;
  /** The tool the message asks the person with, whose call ends it. */
  question?: ClientTool;
  /** The tools of the message, and its access to the platform they act on. */
  tools: MessageToolsAccess;
  /** Aborts when the message is stopped, or its run closed elsewhere. */
  abortSignal: AbortSignal;
  /** Test seam: a session that misbehaves (an abort that never settles). */
  createSession?: (
    options: Parameters<PiCodingAgentSdk["createAgentSession"]>[0],
  ) => Promise<{ session: unknown }>;
  /** Test seam: wraps the opening of the tools to hold a `close()` that never settles. */
  openTools?: typeof openMessageTools;
  /** Grace given to the session's and the MCP client's wind-down. Default 5 s. */
  windDownGraceMs?: number;
  /** Test seam: the turn's time limit. Default `CHAT_TURN_DEADLINE_MS`. */
  deadlineMs?: number;
}

/** How a message ended, for what follows it (the title, the ends of its runs). */
export interface MessageOutcome {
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

const failureSentence = (category: ClientTurnError["category"]): string =>
  category === "unknown" ? "The answer failed." : `The answer failed (${category}).`;

/** Run one admitted message to its end. Never rejects: a failure is recorded as entries. */
export async function runMessageLoop(input: MessageLoopInput): Promise<MessageOutcome> {
  const startedAt = Date.now();
  const deadlineMs = input.deadlineMs ?? CHAT_TURN_DEADLINE_MS;
  const deadlineAt = startedAt + deadlineMs;
  const windDownGraceMs = input.windDownGraceMs ?? SESSION_ABORT_GRACE_MS;
  const { modelBinding, abortSignal, sink, prompt, chatSessionId } = input;
  const model = modelBinding.model;
  /** Aborted with the failure of an integration the message cannot go without. */
  const unavailable = new AbortController();
  const stopped = AbortSignal.any([abortSignal, unavailable.signal]);
  /** That failure, unless the person stopped the message first. */
  const unavailableError = (): unknown =>
    unavailable.signal.aborted && stopped.reason === unavailable.signal.reason
      ? stopped.reason
      : undefined;
  const owner: LargeResultOwner = {
    kind: "chat",
    orgId: input.orgId,
    userId: input.userId,
    id: input.runId,
  };
  const budget = largeResults.open(owner);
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
  const forwardAbort = (): void => turnAbort.abort(stopped.reason);
  if (stopped.aborted) forwardAbort();
  else stopped.addEventListener("abort", forwardAbort, { once: true });
  const deadline = setTimeout(
    () => turnAbort.abort(new Error("chat turn deadline")),
    deadlineAt - Date.now(),
  );
  const abortRace = createAbortRace(signal, () => new Error("chat turn aborted"));

  let opened: OpenedMessageTools | undefined;
  // Every model request of the message, summaries and cache warms included: what it pays.
  const requests = createModelRequestMeter();
  let used: Pick<MessageEnding, "usage" | "cost"> = {};
  let modelCalls = 0;
  let answerText = "";
  /** The agents' answers shown as they are, by the call that returned each. */
  const shownAnswers = new Map<string, string>();
  /** The run whose end a call returned, by the call. */
  const endedRuns = new Map<string, string>();
  let failure: ClientTurnError | undefined;
  /** The integration whose failure to start ended the message. */
  let failedIntegration: string | undefined;
  /** That end, said by no step of the loop yet. */
  let untoldFailure: RunError | undefined;
  let ending: Pick<LoopEnding, "finishReason"> | undefined;

  /** The failure of a turn that threw; the provider's own words stay in the server log. */
  const describeFailure = (error: unknown): RunError => {
    if (error instanceof RequiredIntegrationUnavailableError) {
      failedIntegration = error.integrationId;
    }
    // An integration's own words say nothing of the model: they are not classified.
    failure = classifyClientTurnError(failedIntegration ? undefined : error, input.requestId);
    logger.error("chat message failed", {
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
        ...(failedIntegration ? { integration_id: failedIntegration } : {}),
      },
    };
  };
  const turnEnd = (loop: LoopEnding): Record<string, unknown> => {
    const { error, context } = loop;
    // The loop knows a stop alone: one for want of an integration is the message's failure.
    const unmet = loop.finishReason === "cancelled" ? unavailableError() : undefined;
    if (unmet) untoldFailure = describeFailure(unmet);
    const finishReason = unmet ? "error" : loop.finishReason;
    ending = { finishReason };
    if (error && !failure) {
      failure = classifyClientTurnError(error.message, input.requestId);
      logger.warn("chat turn failed on a model error", {
        ...turnErrorLogIds(input.requestId, failure),
        orgId: input.orgId,
        presetId: input.presetId,
        chatSessionId,
        category: failure.category,
        err: error.message,
      });
    }
    if (finishReason === "deadline") {
      logger.warn("chat turn deadline reached", { chatSessionId, deadlineMs });
    }
    return {
      finish_reason: finishReason,
      ...answeredBy({
        id: input.presetId,
        label: input.modelLabel,
        connectionLabel: input.connectionLabel ?? null,
      }),
      step_count: loop.modelCalls,
      tool_step_budget: CHAT_TOOL_STEP_BUDGET,
      tool_step_budget_reached: loop.callLimitReached,
      ...(failure
        ? {
            error_category: failure.category,
            error_retryable: failure.retryable,
            ...(failure.reason ? { error_reason: failure.reason } : {}),
            ...(failure.requestId ? { request_id: failure.requestId } : {}),
            ...(failedIntegration ? { error_integration: failedIntegration } : {}),
          }
        : {}),
      ...(context ? { context } : {}),
    };
  };

  let closing: Promise<void> | undefined;
  /** Bounded: a close that never settles holds neither the message nor its seat. */
  const closeTools = (): Promise<void> =>
    (closing ??= (async () => {
      if (!opened || (await settledWithin(opened.close(), windDownGraceMs))) return;
      logger.warn("chat MCP close did not settle — tearing the message down anyway", {
        chatSessionId,
        graceMs: windDownGraceMs,
      });
    })());

  /** Every entry handed is stored before the message ends: its end frees the conversation. */
  const endMessage = async (data: Record<string, unknown>): Promise<void> => {
    await append.settled();
    // The calls its sandbox still holds are refused once the run is over. A stop waits for none.
    if (opened && !abortSignal.aborted) {
      await untilAborted(opened.flushCalls(), abortSignal).catch(() => {});
    }
    // Before the run ends: what is still starting would be refused for a run that is over.
    void closeTools();
    // The message's links go with it, and a tool still finishing past this point keeps none.
    largeResults.dispose(owner);
    clearTimeout(deadline);
    stopped.removeEventListener("abort", forwardAbort);
    // A subscription's usage is the run's own row, settled as the run ends: a request a stop cut
    // reports what it used a moment later. The proxy meters its calls itself.
    if (
      modelBinding.metering.kind === "inline" &&
      !(await settledWithin(requests.settled(), windDownGraceMs))
    ) {
      logger.warn("chat message ends with a model request still unmetered", {
        runId: input.runId,
        graceMs: windDownGraceMs,
      });
    }
    const { finishReason = "error" } = ending ?? {};
    await sink
      .end({
        finishReason,
        step: turnEndStep(data),
        ...used,
        // The provider's own words stay in the server log.
        ...(failure
          ? {
              error: {
                message: failedIntegration
                  ? `The integration '${failedIntegration}', which this assistant requires, did not start.`
                  : failureSentence(failure.category),
              },
            }
          : {}),
      })
      .catch((err) => {
        logger.error("chat message end failed", { runId: input.runId, err: String(err) });
      });
    await sink.live?.close().catch(() => {});
  };

  /** Stores one entry of the loop, as the conversation shows it. */
  const store = async (entry: TranscriptEntryBody): Promise<number | undefined> => {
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
        return await append(opened ? presentedCalls(keyed, opened.callPresentations) : keyed);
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
        if (untoldFailure) {
          const { context: data = {} } = untoldFailure;
          await append({ kind: "step", type: "error", level: "error", data });
        }
        return void (await endMessage(entry.data));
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
    logger.info("chat session reconstructed", {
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
        const { usage, cost } = event as { usage?: TokenUsage; cost?: number };
        used = { ...(usage ? { usage } : {}), ...(cost !== undefined ? { cost } : {}) };
        sink.metric?.(event);
        return;
      }
      const entry = event.entry as TranscriptEntryBody;
      // Neither is kept: the instructions weigh more than what is said, the timings are logged.
      if (entry.kind === "message" && entry.role === "system") return;
      if (entry.kind === "step" && entry.type === "runtime_ready") return loopReady(entry.data);
      const id = await store(entry);
      return id === undefined ? undefined : { entryId: String(id) };
    },
    // The message ended with its `turn_end`, what it used included.
    async finalize() {},
  };

  try {
    const delivery = fileDelivery(model);
    const pdfInput = createTurnPdfInput(model, delivery, FILES);
    // `allSettled`: an SDK import failure must not strand a handshake still in flight.
    const construction = Promise.allSettled([
      timed(
        (input.openTools ?? openMessageTools)({
          ...input.tools,
          ...(prompt.kind === "message" ? { userParts: prompt.parts } : {}),
          fileDelivery: delivery,
          pdfInput,
          largeResults: { budget, read: async (uri) => largeResults.read(owner, uri) },
          signal,
          onRequiredFailure: (error) => unavailable.abort(error),
          turnBudget: {
            deadlineAt,
            stepCount: () => modelCalls,
            runId: input.runId,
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
    const tools = (opened = toolsResult.value);
    if (sdkResult.status === "rejected") throw sdkResult.reason;

    // The index policy applies to the manual alone: `input.system` carries org text an agent named
    // after the heading would otherwise truncate.
    const { manual } = tools;
    const system = [
      input.system,
      ...(manual
        ? [
            renderAppstrateManual({
              ...manual,
              instructions: applyOperationIndexPolicy(manual.instructions, model.api),
            }),
          ]
        : []),
      // Of this message alone, at the end: the next one's instructions open on the same bytes.
      ...(tools.notStarted ? [tools.notStarted] : []),
    ].join("\n\n");

    const projectionStartedAt = Date.now();
    const checkpoint = resolveSummaryCheckpoint(input.history, (entryId) =>
      logger.warn("chat summary ignored: its kept history is not before it", { entryId }),
    );
    const kept = input.history.slice(checkpoint?.startIndex ?? 0);
    const read = input.readAttachment;
    const images = await abortRace.race(
      loadAttachmentImages(
        [...kept, prompt].filter(
          (entry): entry is UserEntry => entry.kind === "message" && entry.role === "user",
        ),
        delivery,
        read,
        signal,
        logger,
      ),
    );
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
    const platform = prompt.kind === "step" ? platformPartOf(prompt) : undefined;
    const runner = new PiRunner({
      noWorkspace: true,
      model,
      modelName: input.modelName,
      ...(modelBinding.runtimeApiKey ? { apiKey: modelBinding.runtimeApiKey } : {}),
      systemPrompt: system,
      task:
        prompt.kind === "message"
          ? userModelText(prompt, { ...userText, pdfReceipts }).join("\n\n")
          : [...(platform ? [platformPartText(platform)] : []), String(prompt.data.text)].join(
              "\n\n",
            ),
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
      giveBack: ({ entries, checkpoint: found, ...room }) =>
        afterSummary(
          // The loop knows its prompt as one text: what the platform told in it is on the entry.
          entries.map((entry) => (entry.id === prompt.id ? prompt : entry)),
          found,
          { shown: input.shownSkills, readsSkills: input.readsSkills, ...room },
        ),
      sessionId: piSessionId(input.orgId, chatSessionId),
      extensionFactories: [...tools.extensionFactories, countCalls],
      wireExtensionFactories: [pdfInput.extension],
      toolBudget: budget.tokenBudget,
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
      ...(input.question ? { question: input.question } : {}),
      onDeadline: "answer",
      stopGraceMs: windDownGraceMs,
      // The chat stores what the model received, up to the entry's own limit: a tool result over it
      // keeps the head of its text (`chatToolResponse`), which the next turns replay.
      toolResultByteLimit: TRANSCRIPT_ENTRY_BYTE_LIMIT,
      onDelta: (delta) => {
        timings.firstDeltaMs ??= Date.now() - startedAt;
        sink.live?.delta(delta);
      },
      toolCallStamp: (toolName, _args, presented) => ({
        ...(tools.lookupTools.has(toolName) ? { lookup: true as const } : {}),
        // The platform announces how its own calls are shown (`presentedCalls`).
        ...(presented && "subject" in presented && presented.subject?.id !== PLATFORM_INTEGRATION_ID
          ? { presentation: presented }
          : {}),
      }),
      toolResponse: (_toolName, result, isError, toolCallId) => {
        tools.callPresentations.ended(toolCallId);
        const { endedRunId, shownAnswer, ...record } = chatToolResponse(result, isError);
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
        runId: input.runId,
        input: {},
        timeoutSeconds: Math.max(1, deadlineAt - Date.now()) / 1000,
      },
      eventSink,
      signal: stopped,
    });
  } catch (err) {
    // A message the loop closed was stopped; one it never ran is closed here, the same way.
    if (ending === undefined) {
      const unmet = unavailableError();
      const cut =
        unmet || !signal.aborted ? "error" : abortSignal.aborted ? "cancelled" : "deadline";
      const error = cut === "error" ? describeFailure(unmet ?? err) : undefined;
      const step = (type: "error" | "deadline" | "turn_end", data: Record<string, unknown> = {}) =>
        store({
          kind: "step",
          type,
          level: type === "turn_end" ? "info" : type === "deadline" ? "warn" : "error",
          data,
        }).catch(() => {});
      if (cut === "error") await step("error", error?.context);
      if (cut === "deadline") await step("deadline");
      await step(
        "turn_end",
        turnEnd({
          finishReason: cut,
          ...(error ? { error } : {}),
          modelCalls: 0,
          callLimitReached: false,
        }),
      );
    }
  }

  logger.info("chat turn construction", {
    chatSessionId,
    mcpSurfaceCached: opened?.surfaceCached ?? null,
    ...timings,
  });
  await closeTools();
  return {
    finishReason: ending?.finishReason ?? "error",
    answerText: answerText || [...shownAnswers.values()].join("\n\n"),
  };
}
