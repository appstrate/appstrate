// SPDX-License-Identifier: Apache-2.0

/**
 * Single-shot "runtime ready" signal emitted by any Pi-based runner
 * (CLI `apps/cli/src/commands/run.ts`, GitHub Action) after the bundle
 * is loaded and providers are wired,
 * but before `PiRunner.run()` starts.
 *
 * Purpose: give the user (dashboard or terminal) a first log line
 * immediately on cold starts (Docker pull + workspace init + dynamic
 * tool imports can take seconds) instead of a silent gap between
 * `status=pending` and the first tool call. Routed through the
 * unified event pipeline so it lands in `run_logs` the same way every
 * other canonical event does.
 *
 * Emitted as `appstrate.progress` — not `run.started` — so the webhook
 * event-type catalogue, OpenAPI spec, and downstream `onRunStatusChange`
 * consumers stay unchanged. The platform's `lastEventSequence === 0`
 * check flips `pending → running` on *any* first event, so this progress
 * line doubles as the liveness transition for platform-origin runs
 * without any type-specific server logic.
 *
 * Lives in `@appstrate/runner-pi` so every Pi-based runner (CLI, GitHub
 * Action) emits the exact same signal shape.
 */

import type { EventSink } from "@appstrate/afps-runtime/interfaces";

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
   * Per-phase cold-start durations (ms), merged into the event `data` so the
   * dashboard can see *where* the boot time went (provisioning, bundle
   * prepare, SDK import, MCP connect). Optional — a runner that does not
   * measure them omits it.
   */
  phaseTimings?: Record<string, number>;
}

/**
 * Emit the "runtime ready" progress event. Awaits the sink's POST —
 * the caller runs this just once and the few-ms round-trip is
 * acceptable. Failures propagate to the caller so the bootstrap error
 * path can escalate as needed.
 */
export async function emitRuntimeReady(
  sink: EventSink,
  runId: string,
  payload: RuntimeReadyPayload,
  now: () => number = Date.now,
): Promise<void> {
  await sink.handle({
    type: "appstrate.progress",
    timestamp: now(),
    runId,
    message: `runtime ready in ${Math.round(payload.bootDurationMs)}ms`,
    data: {
      extensions: payload.extensions,
      totalToReadyMs: Math.round(payload.bootDurationMs),
      ...(payload.phaseTimings ?? {}),
    },
    level: "info",
  });
}
