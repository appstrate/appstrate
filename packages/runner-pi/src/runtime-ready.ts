// SPDX-License-Identifier: Apache-2.0

/**
 * Single-shot "runtime ready" signal emitted by any Pi-based runner
 * (CLI `apps/cli/src/commands/run.ts`, GitHub Action) after the bundle
 * is loaded and providers are wired, but before `PiRunner.run()` starts.
 *
 * Purpose: give the user (dashboard or terminal) a first transcript entry
 * immediately on cold starts (Docker pull + workspace init + dynamic tool
 * imports can take seconds) instead of a silent gap between `status=pending`
 * and the first tool call. The platform flips `pending → running` on *any*
 * first event, so this step doubles as the liveness transition.
 *
 * Lives in `@appstrate/runner-pi` so every Pi-based runner emits the same step.
 */

import type { EventSink } from "@appstrate/afps-runtime/interfaces";
import { transcriptEntryEvent, transcriptStep } from "@appstrate/afps-runtime/events";

export interface RuntimeReadyPayload {
  /**
   * Count of the extension factories wired when the runtime reports ready:
   * every integration tool.
   * The CLI has no sidecar boot report. Its run log carries this count for diagnosis.
   */
  extensions: number;
  /** Caller-computed elapsed ms since its own "boot start" (the CLI's command entry). */
  bootDurationMs: number;
  /**
   * Per-phase cold-start durations (ms), merged into the step's `data` so the
   * dashboard can see *where* the boot time went. Optional — a runner that
   * does not measure them omits it.
   */
  phaseTimings?: Record<string, number>;
}

/**
 * Emit the `runtime_ready` step. Awaits the sink's POST — the caller runs
 * this just once and the few-ms round-trip is acceptable. Failures propagate
 * to the caller so the bootstrap error path can escalate as needed.
 */
export async function emitRuntimeReady(
  sink: EventSink,
  runId: string,
  payload: RuntimeReadyPayload,
  now: () => number = Date.now,
): Promise<void> {
  await sink.handle(
    transcriptEntryEvent(
      runId,
      transcriptStep("runtime_ready", "info", {
        extensions: payload.extensions,
        total_to_ready_ms: Math.round(payload.bootDurationMs),
        ...(payload.phaseTimings ?? {}),
      }),
      now,
    ),
  );
}
