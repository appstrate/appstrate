// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The last-turn verdict of a Pi loop: one rule for a run and a chat turn.
 *
 * A settled assistant message is a FAILURE when its `stopReason` is
 *  - `error`, unless a stop was requested and the message is a provider's normalized abort
 *    ("The operation was aborted"): some adapters turn an AbortError into `error`;
 *  - `aborted`, unless a stop was requested (a cancel, a deadline, the loop's own early stop).
 * `stop`, `length`, `toolUse` (and Pi's `pending` / `deferred`) are not failures. A requested
 * stop is `cancelled`, never a failure.
 *
 * The verdict is the LAST assistant message's: a failure the loop recovered from (a later clean
 * message) is no failure of the loop. The last FAILED message is kept apart and never cleared,
 * for a loop cut off before it settles (a deadline), whose cause is a failure it was retrying.
 */

import { classifyModelError } from "@appstrate/core/model-error";
import type { TranscriptFinishReason } from "@appstrate/core/transcript";
import type { RunError } from "@appstrate/afps-runtime/runner";

/** What the verdict reads of one settled assistant message. */
export interface SettledTurn {
  stopReason?: string;
  errorMessage?: string;
}

function isTerminalErrorStop(stopReason: string | undefined): boolean {
  return stopReason === "error" || stopReason === "aborted";
}

/** The provider's message, else a generic one: both stop reasons carry one by SDK contract. */
function terminalErrorMessage(errorMessage: string | undefined): string {
  return typeof errorMessage === "string" && errorMessage.length > 0
    ? errorMessage
    : "The agent's final model turn ended in an error";
}

/** An AbortError a provider adapter reported as `error`. Read only once a stop was requested. */
function isProviderNormalizedAbort(errorMessage: string | undefined): boolean {
  if (typeof errorMessage !== "string") return false;
  const trimmed = errorMessage.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 46) end -= 1;
  const normalized = trimmed.slice(0, end).toLowerCase();
  return normalized === "the operation was aborted" || normalized === "this operation was aborted";
}

/** The message ended on a stop the loop asked for. */
function isRequestedStop(turn: SettledTurn, stopRequested: boolean): boolean {
  return (
    stopRequested && (turn.stopReason === "aborted" || isProviderNormalizedAbort(turn.errorMessage))
  );
}

/** The message is a failure by the rule above. */
export function isFailedTurn(turn: SettledTurn, stopRequested: boolean): boolean {
  return isTerminalErrorStop(turn.stopReason) && !isRequestedStop(turn, stopRequested);
}

/** The transcript's `finish_reason` of a settled assistant message; none for Pi's own states. */
export function finishReasonOf(
  turn: SettledTurn,
  stopRequested: boolean,
): TranscriptFinishReason | undefined {
  switch (turn.stopReason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "toolUse":
      return "tool_call";
    case "error":
    case "aborted":
      return isRequestedStop(turn, stopRequested) ? "cancelled" : "error";
    default:
      return undefined;
  }
}

/** The `error` step data of a failed message: its text and its classification. */
export function failedTurnStepData(turn: SettledTurn): Record<string, unknown> {
  const message = terminalErrorMessage(turn.errorMessage);
  const classified = classifyModelError({ message });
  return {
    message,
    error_category: classified.category,
    retryable: classified.retryable,
    ...(classified.reason ? { reason: classified.reason } : {}),
  };
}

export interface TurnVerdict {
  /** Records a settled assistant message; the last one recorded is the verdict's. */
  latch(turn: SettledTurn, stopRequested: boolean): void;
  /** The loop's failure, read off its last message as judged when latched, or `undefined`. */
  terminalError(): RunError | undefined;
  /** The last failed message of the loop, even one it recovered from. */
  lastUpstreamError(): { stopReason: string; message: string } | undefined;
}

export function createTurnVerdict(): TurnVerdict {
  let last: { turn: SettledTurn; failed: boolean } | undefined;
  let upstream: SettledTurn | undefined;
  return {
    latch(turn, stopRequested) {
      const settled = { stopReason: turn.stopReason, errorMessage: turn.errorMessage };
      // Judged once, here: a stop requested after the message settled does not turn an
      // unrequested abort into a requested one. A requested stop is never recorded as a
      // failure, and never erases one.
      const failed = isFailedTurn(settled, stopRequested);
      last = { turn: settled, failed };
      if (failed) upstream = settled;
    },
    terminalError() {
      if (!last?.failed) return undefined;
      const message = terminalErrorMessage(last.turn.errorMessage);
      return {
        code: "adapter_error",
        message,
        context: { error_category: classifyModelError({ message }).category },
      };
    },
    lastUpstreamError() {
      if (!upstream) return undefined;
      return {
        stopReason: upstream.stopReason!,
        message: terminalErrorMessage(upstream.errorMessage),
      };
    },
  };
}
