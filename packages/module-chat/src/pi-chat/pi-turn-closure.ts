// SPDX-License-Identifier: Apache-2.0

/**
 * How a Pi chat turn CLOSES, and what the user is told about it.
 *
 * `runPiChat` folds a user stop and the turn's wall-clock ceiling
 * (`CHAT_TURN_DEADLINE_MS`) into a single `AbortController`. Tagging the
 * deadline with {@link ChatTurnDeadlineError} is what lets the finish path tell
 * them apart: a user stop is a normal ending (the user already knows), a
 * deadline is a truncation the user must be told about, in a REAL text part
 * (`text-start`/`text-delta`/`text-end`). An `error` chunk would not do — error
 * chunks are transient and never become persisted message parts, which is
 * exactly how a 10-minute turn once ended as an empty message.
 *
 * Every caller is under `pi-chat/`: the rule lives with the only engine that
 * applies it.
 * The step-cap controller stays next door in `pi-chat/turn-control.ts`.
 */

import type { UIMessageChunk } from "ai";
import {
  CHAT_MAX_STEPS,
  CHAT_TOOL_STEP_BUDGET,
  CHAT_TURN_DEADLINE_MS,
  mergeTurnMetadata,
  type AppstrateTurnContext,
  type AppstrateTurnSummary,
  type ChatMessageMetadata,
  type ChatTurnFinishReason,
} from "@appstrate/core/chat-turn-metadata";
import type { PiUsage } from "./pi-events.ts";
import type { MessageOrigin } from "./structured-session.ts";
import type { PiCompaction } from "./ui-stream-mapper.ts";
import {
  classifyClientTurnError,
  clientTurnErrorMarker,
  type ClientTurnError,
} from "../turn-error.ts";

/**
 * Abort reason marking the engine's wall-clock ceiling (as opposed to the user
 * pressing stop). Carries a structural brand as well as the class identity so
 * the check survives a duplicated module instance.
 */
export class ChatTurnDeadlineError extends Error {
  readonly chatTurnDeadline = true;

  constructor(deadlineMs: number) {
    super(`chat turn deadline (${deadlineMs} ms)`);
    this.name = "ChatTurnDeadlineError";
  }
}

/** Whether an abort reason is the turn deadline (and not an explicit stop). */
export function isChatTurnDeadline(reason: unknown): boolean {
  if (reason instanceof ChatTurnDeadlineError) return true;
  return (
    typeof reason === "object" &&
    reason !== null &&
    (reason as { chatTurnDeadline?: unknown }).chatTurnDeadline === true
  );
}

/**
 * Decide how a turn closes: the finish reason to publish, and whether the
 * deadline notice must be written.
 *
 * A genuine engine failure wins over the deadline — an errored turn ALWAYS
 * surfaces its error (the engine's standing invariant), and claiming "time
 * limit" would hide the real cause.
 */
export function resolveTurnClosure(input: {
  aborted: boolean;
  abortReason: unknown;
  finishReason: ChatTurnFinishReason;
}): { finishReason: ChatTurnFinishReason; deadlineReached: boolean } {
  const deadlineReached =
    input.aborted && isChatTurnDeadline(input.abortReason) && input.finishReason !== "error";
  return {
    finishReason: deadlineReached ? "deadline" : input.finishReason,
    deadlineReached,
  };
}

/**
 * User-facing notice for a turn cut by the deadline (French — this product's UI
 * language). Says what happened, that launched runs survive the turn, and how
 * to pick their results back up.
 */
export function turnDeadlineNoticeText(deadlineMs: number): string {
  const minutes = Math.max(1, Math.round(deadlineMs / 60_000));
  return (
    `⏱️ Ce tour a atteint sa limite de temps (${minutes} minutes) et a été interrompu ici.\n\n` +
    `Les runs déjà lancés ne sont pas annulés : ils continuent de s'exécuter en arrière-plan. ` +
    `Envoyez-moi un message pour que je récupère leurs résultats et reprenne le travail où il s'est arrêté.`
  );
}

/**
 * A standalone text part written directly into the UI message stream. Unlike an
 * `error` chunk this becomes a persisted message part, so a reloaded
 * conversation still shows it.
 */
export function turnNoticeChunks(id: string, text: string): UIMessageChunk[] {
  return [
    { type: "text-start", id },
    { type: "text-delta", id, delta: text },
    { type: "text-end", id },
  ];
}

/** Where a projected session entry came from, and the turn's own user message. */
export interface TurnAnchors {
  origins: ReadonlyMap<string, MessageOrigin>;
  branchHeadId: string;
  /**
   * What the next turn sends after a summary anchored on this turn's user message: the system
   * prompt, the summary and this whole turn, estimated. Pi's own estimate counts only the part of
   * the turn it kept, and the next turn reprojects all of it.
   */
  estimateRestart: (summary: string) => number;
}

/**
 * The turn's context and summary, spreadable into {@link closePiTurn}'s input.
 *
 * `context`: the last settled call's tokens by Pi's measure over the window the session ran
 * against, or Pi's estimate after a summary no call followed. Absent when there is neither, when
 * it is zero, or when the turn never bound a model — a zero would claim a measurement.
 *
 * `summary`: Pi's last summary of the turn, written even when no call settled so a failed turn
 * does not pay for it again. A kept entry the projection did not produce is one of this turn's own,
 * so the kept history starts at the turn's user message.
 */
export function turnContextOf(
  measured: {
    lastSettledUsage?: PiUsage;
    compaction?: PiCompaction;
    contextAfterCompaction?: number;
  },
  measure:
    | {
        sizing: { contextWindow: number; compaction: { reserveTokens: number } };
        contextTokens: (usage: PiUsage) => number;
        windowAssumed?: true;
      }
    | undefined,
  anchors?: TurnAnchors,
): { context?: AppstrateTurnContext; summary?: AppstrateTurnSummary } {
  const settled = measured.lastSettledUsage;
  const { compaction } = measured;
  const keptFrom = compaction && anchors?.origins.get(compaction.firstKeptEntryId);
  let afterSummary: number | undefined;
  if (measured.contextAfterCompaction !== undefined && compaction && anchors) {
    // Pi's own estimate, system prompt included, when it kept history the next turn resends as is.
    if (keptFrom) afterSummary = measured.contextAfterCompaction;
    else afterSummary = anchors.estimateRestart(compaction.summary);
  }
  const tokens = !measure ? 0 : (afterSummary ?? (settled ? measure.contextTokens(settled) : 0));
  return {
    ...(measure && tokens > 0
      ? {
          context: {
            tokens,
            window: measure.sizing.contextWindow,
            compactAt: measure.sizing.contextWindow - measure.sizing.compaction.reserveTokens,
            ...(measure.windowAssumed ? { windowAssumed: true as const } : {}),
          },
        }
      : {}),
    ...(compaction && anchors
      ? {
          summary: {
            text: compaction.summary,
            keptFrom: keptFrom ?? { messageId: anchors.branchHeadId, offset: 0 },
            tokensBefore: compaction.tokensBefore,
          },
        }
      : {}),
  };
}

/** Build the persisted terminal metadata shared by every Pi exit path. */
function buildPiTurnMetadata(input: {
  finishReason: ChatTurnFinishReason;
  clientError?: ClientTurnError;
  stepCount: number;
  stepCapReached: boolean;
  lastToolName?: string;
  modelId: string;
  modelLabel: string;
  connectionLabel?: string;
  context?: AppstrateTurnContext;
  summary?: AppstrateTurnSummary;
}): ChatMessageMetadata {
  return mergeTurnMetadata(undefined, {
    finishReason: input.finishReason,
    // Stamped on EVERY exit, the failed ones included: "which model failed" is
    // the question a user asks of a turn that errored, and a turn that bound a
    // model spent its budget whether or not it produced text.
    modelId: input.modelId,
    modelLabel: input.modelLabel,
    ...(input.connectionLabel ? { connectionLabel: input.connectionLabel } : {}),
    ...(input.clientError
      ? {
          errorCategory: input.clientError.category,
          errorRetryable: input.clientError.retryable,
          ...(input.clientError.reason ? { errorReason: input.clientError.reason } : {}),
          ...(input.clientError.requestId ? { requestId: input.clientError.requestId } : {}),
        }
      : {}),
    stepCount: input.stepCount,
    maxSteps: CHAT_MAX_STEPS,
    toolStepBudget: CHAT_TOOL_STEP_BUDGET,
    toolStepBudgetReached: input.stepCapReached,
    maxStepsReached: input.stepCapReached,
    ...(input.lastToolName ? { lastToolName: input.lastToolName } : {}),
    ...(input.context ? { context: input.context } : {}),
    ...(input.summary ? { summary: input.summary } : {}),
  });
}

/** What {@link closePiTurn} produced. */
interface PiTurnClosure {
  /** The chunks to write, in order: optional `start`, error, deadline notice, `finish`. */
  chunks: UIMessageChunk[];
  /** The turn was cut by the wall-clock ceiling — the caller logs it. */
  deadlineReached: boolean;
  /** What the client was told — the caller logs it. */
  clientError?: ClientTurnError;
}

/**
 * Close a Pi chat turn — the ONE place the closing sequence happens.
 *
 * Both of the engine's exits (the loop returning, and an exception escaping
 * setup or the prompt) end the same way: classify the error, surface it as an
 * `error` chunk, resolve the closure, write the deadline notice if the ceiling
 * was reached, and finish with the turn metadata. They differed only in where
 * `finishReason` came from and whether a leading `start` was still owed, so
 * both are parameters here rather than a second copy of the sequence.
 *
 * `error` is the RAW error to surface, or `undefined` when the turn has none.
 * Suppression is the caller's call: an aborted turn passes `undefined` (a stop
 * is a normal ending), while a turn whose loop reported `finishReason: "error"`
 * passes the model's own error text even though it never threw.
 */
export function closePiTurn(input: {
  error?: unknown;
  finishReason: ChatTurnFinishReason;
  /** A `start` chunk was already written for this turn (no leading one is owed). */
  streamStarted: boolean;
  aborted: boolean;
  abortReason: unknown;
  stepCount: number;
  stepCapReached: boolean;
  lastToolName?: string;
  /** The preset the turn bound to, known before the first chunk. */
  modelId: string;
  /** Its display name frozen at write time — never resolved back into a model. */
  modelLabel: string;
  /** The connection that serves the turn, when one is named. */
  connectionLabel?: string;
  requestId?: string;
  context?: AppstrateTurnContext;
  summary?: AppstrateTurnSummary;
  newId?: () => string;
}): PiTurnClosure {
  const newId = input.newId ?? (() => crypto.randomUUID());
  const closure = resolveTurnClosure({
    aborted: input.aborted,
    abortReason: input.abortReason,
    finishReason: input.finishReason,
  });
  const clientError =
    input.error === undefined ? undefined : classifyClientTurnError(input.error, input.requestId);
  const chunks: UIMessageChunk[] = [];

  if (!input.streamStarted) chunks.push({ type: "start", messageId: newId() });
  if (clientError) {
    chunks.push({ type: "error", errorText: clientTurnErrorMarker(clientError) });
  }
  if (closure.deadlineReached) {
    chunks.push(...turnNoticeChunks(newId(), turnDeadlineNoticeText(CHAT_TURN_DEADLINE_MS)));
  }
  chunks.push({
    type: "finish",
    messageMetadata: buildPiTurnMetadata({
      finishReason: closure.finishReason,
      ...(clientError ? { clientError } : {}),
      stepCount: input.stepCount,
      stepCapReached: input.stepCapReached,
      ...(input.lastToolName ? { lastToolName: input.lastToolName } : {}),
      modelId: input.modelId,
      modelLabel: input.modelLabel,
      ...(input.connectionLabel ? { connectionLabel: input.connectionLabel } : {}),
      ...(input.context ? { context: input.context } : {}),
      ...(input.summary ? { summary: input.summary } : {}),
    }),
  });
  return {
    chunks,
    deadlineReached: closure.deadlineReached,
    ...(clientError ? { clientError } : {}),
  };
}
