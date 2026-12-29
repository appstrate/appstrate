// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The one subscriber to a Pi session, whatever the surface (a run, a chat turn). It turns Pi's
 * events into:
 *  - SETTLED transcript entries ({@link TranscriptDriverOptions.onEntry}): each assistant message
 *    at `message_end`, each tool response at `tool_execution_end`, each compaction at
 *    `compaction_end`, an `error` step after a failed message, and the host's own entries
 *    ({@link TranscriptDriver.emitEntry}). Pi's own user messages (the prompt echo, a steer) are
 *    never entries: the host records what it injects as a step;
 *  - LIVE deltas ({@link TranscriptDriverOptions.onDelta}) from `message_update`, never stored;
 *  - the last-turn verdict (`verdict.ts`), latched on `message_end`, `turn_end` and `agent_end`;
 *  - the usage, added once per model request (`usage.ts`): each request the host's
 *    {@link TranscriptDriverOptions.requests} meter sees, and each message Pi settles.
 *
 * Every entry is bounded before it leaves: tool arguments and responses at the loop's tool
 * budget, then the whole entry as the store keeps it (`fitTranscriptEntry`). The arguments of a
 * call to hand over have no budget of their own: a call the entry does not hold whole is refused
 * ({@link TranscriptDriver.clientCallRefusal}).
 */

import {
  fitTranscriptEntry,
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  type TranscriptDelta as TranscriptStreamDelta,
  type TranscriptEntryBody,
  type TranscriptStepLevel,
  type TranscriptStepType,
} from "@appstrate/core/transcript";
import { boundContent } from "@appstrate/core/bounded-content";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import type { ModelCost } from "@appstrate/core/module";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import type { RunError, TerminalRunResult, TokenUsage } from "@appstrate/afps-runtime/runner";
import type { AssistantMessage, PiSdkAgentSessionEvent } from "../pi-sdk.ts";
import { OUTPUT_TOOL_NAME } from "../harness-tools.ts";
import { isOpeningMessage } from "../opening-call.ts";
import type { PlatformToolResult } from "../platform-result.ts";
import {
  createTurnVerdict,
  failedTurnStepData,
  finishReasonOf,
  isFailedTurn,
  type SettledTurn,
} from "./verdict.ts";
import {
  createUsageAccumulator,
  requestUsage,
  type MeteredRequest,
  type ModelRequestMeter,
  type PiUsage,
} from "./usage.ts";

export type TranscriptStepEntry = Extract<TranscriptEntryBody, { kind: "step" }>;
type AssistantEntry = Extract<TranscriptEntryBody, { kind: "message"; role: "assistant" }>;
type AssistantPart = AssistantEntry["parts"][number];

/**
 * A live piece of the assistant message being streamed: a stream `delta` frame before the host
 * names its turn, message and `seq`. `index` is the block's position in that message as Pi streams
 * it; the settled entry, which replaces the deltas, drops empty blocks.
 */
export type TranscriptDelta = Pick<
  TranscriptStreamDelta,
  "type" | "index" | "delta" | "id" | "name"
>;

/** What the driver reads of the loop's usage, at each moment a host reports it. */
export interface UsageSnapshot {
  usage: TokenUsage;
  /** `undefined` for an unpriced model. */
  cost: number | undefined;
}

/**
 * How many calls `output` may refuse before the loop is failed: a refusal invites a retry, which
 * never ends for a payload the model cannot fix.
 */
export const MAX_OUTPUT_REJECTIONS = 5;

/**
 * What a host knows of a tool call when it is made: how it is shown, whether it only looks up,
 * whether its tool is the calling application's, or asks the person.
 */
export interface ToolCallStamp {
  presentation?: ToolPresentation;
  lookup?: true;
  /** Its success hands the call over: no response is recorded, and the loop is settled. */
  client?: true;
  /** Handed over as a `client` call, one by message of the model. */
  question?: true;
}

/** What a host keeps of one tool response in place of Pi's raw result. */
export interface ToolResponseRecord {
  response: unknown;
  presentation?: ToolPresentation;
  actedSpaceIds?: string[];
}

export interface TranscriptDriverOptions {
  /**
   * Each settled entry, bounded, with the Pi message it settles for an assistant entry. Resolves
   * with the id it was stored under, if any. A rejection is dropped: {@link TranscriptDriver.settle}
   * waits.
   */
  onEntry: (entry: TranscriptEntryBody, source?: object) => void | Promise<string | void>;
  /** Each live delta. Absent: none is built. */
  onDelta?: (delta: TranscriptDelta) => void;
  /** The loop's usage, after each model request that reported tokens; at `agent_end`, if not yet. */
  onUsage?: (snapshot: UsageSnapshot) => void | Promise<void>;
  /** A stop was requested (a cancel, a deadline): an aborted message that follows is no failure. */
  stopRequested?: () => boolean;
  /** What a call of `toolName` with `args` is known to be when made; stamped on its `tool_call` part. */
  toolCallStamp?: (toolName: string, args: unknown) => ToolCallStamp | undefined;
  /** What the response to call `toolCallId` records of Pi's `result`. Default: {@link recordedResult}. */
  toolResponse?: (
    toolName: string,
    result: unknown,
    isError: boolean,
    toolCallId: string,
  ) => ToolResponseRecord;
  /**
   * Byte budget of one call's arguments, a call to hand over apart, and of its response.
   * Default `boundContent`'s.
   */
  toolResultByteLimit?: number;
  /**
   * The session's model requests (`createPiSession`'s `requestMeter`): every paid call, a
   * compaction's included, and when each was sent. Absent: only the messages Pi settles are
   * counted, and no wait for a first token is recorded.
   */
  requests?: ModelRequestMeter;
  /** The model's rate card: its tiers band the usage. */
  cost?: ModelCost | null;
  /** No rates back the model: no cost is reported. */
  unpriced?: boolean;
  /**
   * The loop owes one call of the `output` harness tool: its first success settles the loop, and
   * so do {@link MAX_OUTPUT_REJECTIONS} refusals, which fail it.
   */
  outputRequired?: boolean;
  /**
   * Called synchronously at the end of a turn once `output`, or a call handed over, has settled
   * the loop: the host stops it. Not before, so the calls made beside it run to their end.
   */
  onLoopSettled?: () => void;
  /** The window the model runs against, stamped on each assistant message; `assumed`: the fallback. */
  contextWindow?: { tokens: number; assumed?: boolean };
  /**
   * The model each assistant message names (its `model`), when the id the loop requests is not
   * the model's (the platform's model entry, or an alias's backing); its errors too. Default: Pi's.
   */
  model?: string;
  now?: () => number;
}

export interface TranscriptDriver {
  /** Records a host entry (the prompt, a step), bounded. Resolves once it is handled. */
  emitEntry(entry: TranscriptEntryBody): Promise<void>;
  emitStep(
    type: TranscriptStepType,
    level: TranscriptStepLevel,
    data: Record<string, unknown>,
  ): Promise<void>;
  /** The loop is complete: `output` succeeded, or a call was handed over. */
  readonly completed: boolean;
  /** A call was handed over, to the calling application or to the person. */
  readonly handedOver: boolean;
  /**
   * The call handed over that asks the person a question; `"lost"`: its entry has no id. To be read
   * once {@link settle} resolved.
   */
  readonly asked: TerminalRunResult["asked"];
  /**
   * Why the latest message's call `toolCallId` cannot be handed over: who answers it reads the
   * stored arguments, and the entry does not hold them whole; or it asks the person again.
   */
  clientCallRefusal(toolCallId: string): string | undefined;
  /** The `output` call in flight is refused for coming too early: only a row of these fails the loop. */
  deferOutput(): void;
  usage(): TokenUsage;
  cost(): number | undefined;
  /** The loop's failure: `output` refused too often, else the last message's verdict. */
  terminalError(): RunError | undefined;
  /** Model requests started so far (assistant messages Pi began, the host's opening apart). */
  modelCalls(): number;
  /** The last failed message, even one the loop recovered from. */
  lastUpstreamError(): { stopReason: string; message: string } | undefined;
  /**
   * Waits for every model request the meter has seen to settle: a late one is paid, and counted
   * once settled. Unbounded: a host bounds it before reading the usage.
   */
  settleRequests(): Promise<void>;
  /**
   * Waits for every entry and usage report handed to the host so far; never for a request still
   * in flight ({@link settleRequests}).
   */
  settle(): Promise<void>;
}

/** The session surface the driver subscribes to. */
export interface DrivableSession {
  subscribe(listener: (event: unknown) => void): unknown;
}

// ─── Pi's event shapes, as read ──────────────────────────────────────

interface PiContentBlock {
  type: string;
  text?: string;
  textSignature?: string;
  thinking?: string;
  thinkingSignature?: string;
  redacted?: boolean;
  id?: string;
  name?: string;
  arguments?: unknown;
  thoughtSignature?: string;
}
interface PiMessage {
  role?: string;
  content?: unknown;
  stopReason?: string;
  errorMessage?: string;
  api?: string;
  provider?: string;
  model?: string;
  providerThinkingLevel?: string;
  usage?: PiUsage;
}
interface PiAssistantMessageEvent {
  type: string;
  contentIndex?: number;
  delta?: string;
  partial?: { content?: unknown };
}
interface PiCompactionResult {
  summary: string;
  firstKeptEntryId?: string;
  tokensBefore: number;
  estimatedTokensAfter?: number;
  usage?: PiUsage;
}
type PiEvent =
  | { type: "message_update"; message?: PiMessage; assistantMessageEvent?: PiAssistantMessageEvent }
  | { type: "message_start"; message?: PiMessage }
  | { type: "message_end"; message?: PiMessage }
  | { type: "turn_end"; message?: PiMessage }
  | { type: "agent_end"; messages?: PiMessage[] }
  | { type: "tool_execution_start"; toolCallId?: string; parentToolCallId?: string }
  | {
      type: "tool_execution_end";
      toolCallId?: string;
      toolName?: string;
      result?: unknown;
      isError?: boolean;
      parentToolCallId?: string;
    }
  | { type: "compaction_end"; result?: PiCompactionResult };

// Compile-time pins: a renamed vendor field is silent loss here (no crash), so each read shape
// must still fit Pi's, and each OPTIONAL field read is pinned by name (assignability alone does
// not see a dropped optional member).
type Conforms<Vendor, Ours> = [Vendor] extends [Ours]
  ? true
  : { error: "a Pi event no longer fits the driver's view"; vendor: Vendor; ours: Ours };
type HasKey<T, K extends string> = K extends keyof T
  ? true
  : { error: "a Pi shape no longer carries this field"; missing: K; vendor: T };
type VendorEvent<T extends string> = Extract<PiSdkAgentSessionEvent, { type: T }>;
type VendorContent = AssistantMessage["content"][number];
type VendorCompactionResult = NonNullable<VendorEvent<"compaction_end">["result"]>;
type _PiEventConforms = Conforms<
  VendorEvent<
    | "message_update"
    | "message_start"
    | "message_end"
    | "turn_end"
    | "agent_end"
    | "tool_execution_start"
    | "tool_execution_end"
    | "compaction_end"
  >,
  PiEvent
> &
  Conforms<AssistantMessage, PiMessage> &
  Conforms<VendorContent, PiContentBlock> &
  HasKey<AssistantMessage, "errorMessage" | "api" | "provider" | "providerThinkingLevel"> &
  HasKey<Extract<VendorContent, { type: "text" }>, "textSignature"> &
  HasKey<Extract<VendorContent, { type: "thinking" }>, "thinkingSignature" | "redacted"> &
  HasKey<Extract<VendorContent, { type: "toolCall" }>, "thoughtSignature"> &
  HasKey<VendorEvent<"tool_execution_end">, "parentToolCallId"> &
  HasKey<VendorCompactionResult, "usage" | "estimatedTokensAfter">;
const _assertPiEventConforms: _PiEventConforms = true;
void _assertPiEventConforms;

// ─── Mapping ─────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentBlocks(message: PiMessage): PiContentBlock[] {
  return Array.isArray(message.content)
    ? message.content.filter((block): block is PiContentBlock => isRecord(block))
    : [];
}

/**
 * What the transcript keeps of Pi's `result`: what its model reads, never the `details` beside it,
 * a pointer standing for the bytes the loop alone holds, the note a memory call changed, and how
 * the platform says it is shown.
 */
function recordedResult(result: unknown): ToolResponseRecord {
  if (!isRecord(result) || !Array.isArray(result.content)) return { response: result };
  const { content, persistedContent, presentation, memory } = result as Pick<
    PlatformToolResult,
    "content" | "persistedContent" | "presentation" | "memory"
  >;
  return {
    response: { content: persistedContent ?? content, ...(memory ? { memory } : {}) },
    ...(presentation ? { presentation } : {}),
  };
}

/** `text` with the model id `from`, whole, named `to`: Pi names the model it requests in its errors. */
export function renameModel<T extends string | undefined>(
  text: T,
  from?: string,
  to?: string,
): T | string {
  if (!text || !from || to === undefined) return text;
  const whole = new RegExp(`(?<![\\w.-])${RegExp.escape(from)}(?![\\w-]|\\.\\w)`, "g");
  return text.replace(whole, () => to);
}

export function createTranscriptDriver(
  session: DrivableSession,
  options: TranscriptDriverOptions,
): TranscriptDriver {
  const now = options.now ?? Date.now;
  const limit = options.toolResultByteLimit;
  const verdict = createTurnVerdict();
  // User and tool-result messages are framed by `message_start` too: only an assistant's opens a response.
  let responseStartedAt: number | undefined;
  // The first `message_update` of the message in progress. `message_start` marks the response's
  // headers, or comes with that update on a route that holds it (`routeModelRequests`).
  let firstTokenAt: number | undefined;
  const sizing = options.contextWindow;
  const windowStamp =
    sizing && Number.isInteger(sizing.tokens) && sizing.tokens > 0
      ? {
          context_window: sizing.tokens,
          ...(sizing.assumed ? { context_window_assumed: true as const } : {}),
        }
      : {};
  const usage = createUsageAccumulator({
    ...(options.cost !== undefined ? { cost: options.cost } : {}),
    ...(options.unpriced ? { unpriced: true } : {}),
  });

  let outputCompleted = false;
  let outputRejections = 0;
  let outputDeferring = 0;
  let outputDeferrals = 0;
  let outputExhausted: RunError | undefined;
  /**
   * The latest message's calls to hand over, those its entry holds whole; some models use an id
   * again.
   */
  const clientCalls = new Set<string>();
  /** The latest message's calls that ask the person again, beside the one handed over. */
  const furtherQuestions = new Set<string>();
  /** The latest message's first question, and the id its entry was stored under. */
  let questionCall: { id: string; entryId?: string } | undefined;
  let handedOver = false;
  let asked: typeof questionCall;
  const completed = (): boolean => outputCompleted || handedOver;
  const loopSettled = (): boolean => completed() || outputExhausted !== undefined;
  // The loop's own early stop once settled is a requested stop too.
  const stopRequested = (): boolean => options.stopRequested?.() === true || loopSettled();

  const pending = new Set<Promise<void>>();
  const track = (work: () => unknown): Promise<void> => {
    let promise: Promise<void>;
    try {
      promise = Promise.resolve(work()).then(
        () => {},
        () => {},
      );
    } catch {
      promise = Promise.resolve();
    }
    const tracked = promise.finally(() => pending.delete(tracked));
    pending.add(tracked);
    return tracked;
  };

  const emitEntry = (entry: TranscriptEntryBody): Promise<void> => {
    // The model was given news of its child runs, an alert at most once each.
    if (
      entry.kind === "step" &&
      (entry.type === "child_run_ended" || entry.type === "child_run_alert")
    ) {
      outputDeferrals = 0;
    }
    const { entry: fitted } = fitTranscriptEntry(entry);
    return track(() => options.onEntry(fitted));
  };
  const emitStep = (
    type: TranscriptStepType,
    level: TranscriptStepLevel,
    data: Record<string, unknown>,
  ): Promise<void> => emitEntry(transcriptStep(type, level, data));
  let usageReported = false;
  const reportUsage = (): void => {
    usageReported = true;
    const onUsage = options.onUsage;
    if (onUsage) void track(() => onUsage({ usage: usage.total(), cost: usage.cost() }));
  };

  // Each message is settled, latched and counted once: Pi hands the same object to `message_end`,
  // `turn_end` and `agent_end`, and the meter sees it as the request's result.
  const settledMessages = new WeakSet<object>();
  const latchedMessages = new WeakSet<object>();
  const countedRequests = new WeakSet<object>();

  const countRequest = (request: MeteredRequest): void => {
    if (countedRequests.has(request)) return;
    countedRequests.add(request);
    if (!request.usage) return;
    usage.add(request.usage);
    usageReported = false;
    if ((request.usage.input ?? 0) > 0 || (request.usage.output ?? 0) > 0) reportUsage();
  };
  options.requests?.subscribe(countRequest);

  const latch = (message: PiMessage): void => {
    if (latchedMessages.has(message)) return;
    latchedMessages.add(message);
    const turn: SettledTurn = {
      stopReason: message.stopReason,
      errorMessage: renameModel(message.errorMessage, message.model, options.model),
    };
    const requested = stopRequested();
    verdict.latch(turn, requested);
    if (isFailedTurn(turn, requested)) void emitStep("error", "error", failedTurnStepData(turn));
  };

  const assistantParts = (message: PiMessage): AssistantPart[] =>
    contentBlocks(message).flatMap((block): AssistantPart[] => {
      switch (block.type) {
        case "text":
          // Gemini may sign a part with no text, which its next request must hold.
          if (!block.text && !(block.textSignature && message.api === "google-generative-ai")) {
            return [];
          }
          return [
            {
              type: "text",
              content: block.text ?? "",
              ...(block.textSignature ? { signature: block.textSignature } : {}),
            },
          ];
        case "thinking": {
          const content = block.thinking ?? "";
          if (!content && !block.redacted && !block.thinkingSignature) return [];
          return [
            {
              type: "reasoning",
              content,
              ...(block.redacted ? { redacted: true as const } : {}),
              ...(block.thinkingSignature ? { signature: block.thinkingSignature } : {}),
            },
          ];
        }
        case "toolCall": {
          if (!block.id || !block.name) return [];
          const stamp = options.toolCallStamp?.(block.name, block.arguments);
          const args = block.arguments ?? {};
          const kept = stamp?.client || stamp?.question ? args : boundContent(args, limit);
          return [
            {
              type: "tool_call",
              id: block.id,
              name: block.name,
              arguments: kept,
              // The signature names the whole call.
              ...(block.thoughtSignature && kept === args
                ? { signature: block.thoughtSignature }
                : {}),
              ...(stamp?.presentation ? { presentation: stamp.presentation } : {}),
              ...(stamp?.lookup ? { lookup: true as const } : {}),
              ...(stamp?.client ? { client: true as const } : {}),
              ...(stamp?.question ? { question: true as const } : {}),
            },
          ];
        }
        default:
          return [];
      }
    });

  const settleAssistantMessage = (message: PiMessage): void => {
    if (settledMessages.has(message)) return;
    settledMessages.add(message);
    const latencyMs =
      responseStartedAt === undefined ? undefined : Math.max(0, now() - responseStartedAt);
    // By the message's own request: a summary's or a cache warm's settles another object.
    const sentAt = options.requests?.startedAt(message);
    const firstTokenMs =
      sentAt === undefined || firstTokenAt === undefined
        ? undefined
        : Math.max(0, firstTokenAt - sentAt);
    responseStartedAt = undefined;
    firstTokenAt = undefined;
    const ownUsage = message.usage ? requestUsage(message.usage, options.cost) : undefined;
    const finishReason = finishReasonOf(
      { stopReason: message.stopReason, errorMessage: message.errorMessage },
      stopRequested(),
    );
    clientCalls.clear();
    furtherQuestions.clear();
    questionCall = undefined;
    const parts = assistantParts(message);
    // The host's own opening: no model wrote it, so nothing of a request is said of it.
    const opening = isOpeningMessage(message);
    const model = options.model ?? message.model;
    // A request the loop stopped before the model wrote anything (the stop of a settled loop, a
    // cancel between two requests) is no message: counted and latched, never recorded.
    if (finishReason !== "cancelled" || parts.length > 0) {
      const { entry } = fitTranscriptEntry({
        kind: "message",
        role: "assistant",
        parts,
        ...(finishReason ? { finish_reason: finishReason } : {}),
        ...(opening
          ? {}
          : {
              ...(typeof model === "string" && model ? { model } : {}),
              ...(message.providerThinkingLevel ? { effort: message.providerThinkingLevel } : {}),
              ...(ownUsage ? { usage: ownUsage } : {}),
              ...(firstTokenMs !== undefined ? { time_to_first_token_ms: firstTokenMs } : {}),
              ...(latencyMs !== undefined ? { latency_ms: latencyMs } : {}),
              ...windowStamp,
            }),
      });
      // A part kept whole is the same object.
      const whole = new Set<unknown>("parts" in entry ? entry.parts : []);
      for (const part of parts) {
        if (part.type !== "tool_call" || !(part.client || part.question)) continue;
        if (part.question && questionCall !== undefined) furtherQuestions.add(part.id);
        else if (whole.has(part)) clientCalls.add(part.id);
        if (part.question) questionCall ??= { id: part.id };
      }
      const question = questionCall;
      void track(async () => {
        const entryId = await options.onEntry(entry, message);
        if (question && entryId) question.entryId = entryId;
      });
    }
    latch(message);
    countRequest(message);
  };

  const toolStarts = new Map<string, number>();

  const settleToolCall = (event: Extract<PiEvent, { type: "tool_execution_end" }>): void => {
    const isError = event.isError === true;
    if (event.toolCallId) {
      const startedAt = toolStarts.get(event.toolCallId);
      toolStarts.delete(event.toolCallId);
      if (!isError && clientCalls.has(event.toolCallId)) {
        handedOver = true;
        if (event.toolCallId === questionCall?.id) asked = questionCall;
        return; // Its response is the application's to give.
      }
      const kept =
        options.toolResponse?.(event.toolName ?? "", event.result, isError, event.toolCallId) ??
        recordedResult(event.result);
      void emitEntry({
        kind: "message",
        role: "tool",
        parts: [
          {
            type: "tool_call_response",
            id: event.toolCallId,
            response: boundContent(kept.response, limit),
            is_error: isError,
            ...(startedAt !== undefined ? { duration_ms: Math.max(0, now() - startedAt) } : {}),
            ...(kept.actedSpaceIds?.length ? { acted_space_ids: kept.actedSpaceIds } : {}),
            ...(kept.presentation ? { presentation: kept.presentation } : {}),
          },
        ],
      });
    }
    if (!options.outputRequired || loopSettled()) return; // The first verdict stands.
    if (event.toolName !== OUTPUT_TOOL_NAME) {
      if (!isError) outputDeferrals = 0;
      return;
    }
    if (!isError) {
      outputCompleted = true;
      return;
    }
    const deferred = outputDeferring > 0;
    if (deferred) outputDeferring -= 1;
    const refused = deferred ? ++outputDeferrals : ++outputRejections;
    if (refused < MAX_OUTPUT_REJECTIONS) return;
    outputExhausted = {
      code: "terminal_tool_rejected",
      message:
        `The \`${OUTPUT_TOOL_NAME}\` tool refused ${refused} calls from the agent, so ` +
        "the run was stopped instead of retrying until its timeout. Each refusal is in the transcript.",
    };
    void emitStep("error", "error", {
      message: outputExhausted.message,
      code: outputExhausted.code,
    });
  };

  const streamDelta = (event: PiAssistantMessageEvent): void => {
    const onDelta = options.onDelta;
    if (!onDelta || typeof event.delta !== "string" || typeof event.contentIndex !== "number") {
      return;
    }
    const index = event.contentIndex;
    switch (event.type) {
      case "text_delta":
        onDelta({ type: "text", index, delta: event.delta });
        return;
      case "thinking_delta":
        onDelta({ type: "reasoning", index, delta: event.delta });
        return;
      case "toolcall_delta": {
        const content = event.partial?.content;
        const block = Array.isArray(content)
          ? (content[index] as PiContentBlock | undefined)
          : undefined;
        onDelta({
          type: "tool_call",
          index,
          delta: event.delta,
          ...(block?.id ? { id: block.id } : {}),
          ...(block?.name ? { name: block.name } : {}),
        });
        return;
      }
    }
  };

  let modelCalls = 0;
  session.subscribe((raw) => {
    const event = raw as PiEvent;
    switch (event.type) {
      case "message_start":
        if (event.message?.role === "assistant" && !isOpeningMessage(event.message)) {
          modelCalls += 1;
          responseStartedAt = now();
        }
        return;
      case "message_update":
        if (event.message?.role === "assistant" && event.assistantMessageEvent) {
          firstTokenAt ??= now();
          streamDelta(event.assistantMessageEvent);
        }
        return;
      case "message_end":
        if (event.message?.role === "assistant") settleAssistantMessage(event.message);
        return;
      case "turn_end":
        if (event.message?.role === "assistant") latch(event.message);
        if (loopSettled()) options.onLoopSettled?.();
        return;
      case "agent_end": {
        const last = event.messages?.findLast((message) => message.role === "assistant");
        if (last) latch(last);
        if (!usageReported) reportUsage();
        return;
      }
      // A tool's own nested calls (`ctx.executeTool`) are not calls of the model's message.
      case "tool_execution_start":
        if (event.toolCallId && !event.parentToolCallId) toolStarts.set(event.toolCallId, now());
        return;
      case "tool_execution_end":
        if (!event.parentToolCallId) settleToolCall(event);
        return;
      case "compaction_end": {
        // Shown on the step, never counted here: the meter counted each summary request, and a
        // failed pass, which carries no result, was billed all the same.
        const result = event.result;
        if (!result) return;
        const passUsage = result.usage ? requestUsage(result.usage, options.cost) : undefined;
        const passCost = options.unpriced ? undefined : result.usage?.cost?.total;
        void emitStep("compaction", "info", {
          summary: result.summary,
          tokens_before: result.tokensBefore,
          ...(result.estimatedTokensAfter !== undefined
            ? { tokens_after: result.estimatedTokensAfter }
            : {}),
          ...(result.firstKeptEntryId ? { first_kept_entry_id: result.firstKeptEntryId } : {}),
          ...(passUsage ? { usage: passUsage } : {}),
          ...(passCost !== undefined ? { cost: passCost } : {}),
        });
        return;
      }
    }
  });

  return {
    emitEntry,
    emitStep,
    get completed() {
      return completed();
    },
    get handedOver() {
      return handedOver;
    },
    get asked() {
      if (!asked) return undefined;
      const { id, entryId } = asked;
      return entryId === undefined ? "lost" : { entry_id: entryId, tool_call_id: id };
    },
    clientCallRefusal: (toolCallId) =>
      clientCalls.has(toolCallId)
        ? undefined
        : furtherQuestions.has(toolCallId)
          ? "Not shown to the user: only the first of the calls you make together is. Put all your " +
            "questions in one call."
          : "The arguments of this call are too large, and the application did not get them. A " +
            "message of yours, its text and all its calls together, holds at most " +
            `${TRANSCRIPT_ENTRY_BYTE_LIMIT / 1024} KiB as JSON. Call again with shorter arguments, ` +
            "or fewer calls at once.",
    deferOutput() {
      outputDeferring += 1;
    },
    usage: () => usage.total(),
    cost: () => usage.cost(),
    terminalError: () => outputExhausted ?? verdict.terminalError(),
    modelCalls: () => modelCalls,
    lastUpstreamError: () => verdict.lastUpstreamError(),
    async settleRequests() {
      await options.requests?.settled();
    },
    async settle() {
      await Promise.allSettled([...pending]);
    },
  };
}
