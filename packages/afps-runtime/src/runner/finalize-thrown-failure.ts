// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Shared thrown-failure epilogue for the Pi AFPS runner.
 *
 * The runner wraps its session loop in a `try/catch` whose catch arm
 * runs the same skeleton when the session throws (as opposed to ending
 * with an authoritative terminal verdict):
 *
 *   1. if the run was aborted, RETHROW immediately — the caller's
 *      `finally` owns cancellation cleanup, the runner must NOT finalize;
 *   2. record the failure as an `error` transcript step;
 *   3. best-effort wait for the sink writes still in flight, so they land
 *      before `finalize` (every event is already captured; this adds none);
 *   4. reduce the captured events into a {@link TerminalRunResult}, stamp
 *      the failure error + terminal status + the runner's own token-usage
 *      snapshot, and `finalize` it.
 *
 * The pieces a runner may customise are injected so the epilogue stays
 * generic:
 *
 * - **usage** is PASSED IN, never computed here — the runner reads it
 *   from its own accumulator (the transcript driver's for Pi).
 * - **buildError** shapes the {@link RunError} from the message — the
 *   default is `{ message, stack }`.
 * - **stamp** applies any extra terminal fields after usage — Pi stamps
 *   `cost`.
 *
 * The abort-rethrow MUST stay first, and the sink writes MUST be
 * best-effort (a dead one cannot be allowed to mask the failure), so this helper
 * owns both invariants for the runner.
 */

import type { RunEvent } from "@afps-spec/types";
import { fitTranscriptEntry } from "@appstrate/core/transcript";

import { transcriptEntryEvent, transcriptStep } from "../events/transcript.ts";

import type {
  RunError,
  RunTerminalStatus,
  RunResult,
  TerminalRunResult,
  TokenUsage,
} from "../types/run-result.ts";

/** Minimal sink surface the epilogue needs — just the terminal `finalize`. */
interface FinalizeSink {
  finalize(result: TerminalRunResult): Promise<void>;
}

export interface FinalizeThrownFailureOptions {
  /** Online result accumulated before the session failed. */
  output: RunResult;
  /** The error thrown out of the session loop. */
  err: unknown;
  /** Abort signal — when already aborted, `err` is rethrown and nothing is finalized. */
  signal: AbortSignal | undefined;
  /** Run id stamped onto the `error` step's event. */
  runId: string;
  /** Clock — used for the `error` step's event timestamp. */
  now: () => number;
  /** The run's single event sink writer (captures + forwards each event). */
  emit: (event: RunEvent) => Promise<void>;
  /**
   * Best-effort wait for the runner's in-flight sink writes, so they land before
   * `finalize`; it adds no event. This helper guarantees it cannot throw past it.
   */
  settlePending: () => Promise<void>;
  /** Terminal sink. */
  eventSink: FinalizeSink;
  /**
   * Runner-sourced token-usage snapshot stamped onto the failed result.
   * Very early failures must pass an explicit zero snapshot.
   */
  usage: TokenUsage;
  /**
   * Builds the {@link RunError} attached to the reduced result. Defaults to
   * `{ message, stack }`.
   */
  buildError?: (message: string, err: unknown) => RunError;
  /**
   * Terminal status stamped on the result. Defaults to `"failed"`. A
   * runner-enforced timeout passes `"timeout"` so the run surfaces its
   * specific terminal cause instead of a generic failure.
   */
  terminalStatus?: Exclude<RunTerminalStatus, "success" | "input_required">;
  /** Extra terminal stamping (cost / durationMs) applied after `usage`. */
  stamp?: (result: TerminalRunResult, usage: TokenUsage) => void;
}

/** Same extraction as `@appstrate/core/errors`' `getErrorMessage`. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function finalizeThrownFailure(opts: FinalizeThrownFailureOptions): Promise<void> {
  const { output, err, signal, runId, now, emit, settlePending, eventSink, usage } = opts;

  // 1. Cancellation: propagate without finalizing — the caller's finally
  //    block decides. MUST stay first so an aborted run never produces a
  //    spurious `failed` finalize.
  if (signal?.aborted) throw err;

  const message = errorMessage(err);
  const buildError =
    opts.buildError ??
    ((m: string, e: unknown): RunError => ({
      message: m,
      stack: e instanceof Error ? e.stack : undefined,
    }));
  const resultError = buildError(message, err);

  // 2. Record the failure as an `error` step. `buildError`'s structured
  //    `context` rides in the step's data: the finalize body's RunError is
  //    persisted by its `message` alone (`runs.error` is a text column), so
  //    the step is the only path by which that context reaches storage.
  //    Best-effort: a refused step must not take the failure's place.
  await emit(
    transcriptEntryEvent(
      runId,
      fitTranscriptEntry(
        transcriptStep("error", "error", {
          ...resultError.context,
          message: resultError.message,
          ...(resultError.code !== undefined ? { code: resultError.code } : {}),
        }),
      ).entry,
      now,
    ),
  ).catch(() => {});

  // 3. Best-effort wait for the in-flight sink writes, so they land before
  //    `finalize`; every event is already captured. A failed wait must NOT
  //    mask the failure.
  try {
    await settlePending();
  } catch {
    /* best-effort — the run outcome is decided below regardless */
  }

  // Partial output already emitted by the run survives every terminal failure.
  const result: TerminalRunResult = {
    ...output,
    error: resultError,
    status: opts.terminalStatus ?? "failed",
    usage,
  };
  opts.stamp?.(result, usage);
  await eventSink.finalize(result);
}
