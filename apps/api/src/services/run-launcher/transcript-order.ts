// SPDX-License-Identifier: Apache-2.0

/**
 * The in-process run's sink, as its transcript needs it:
 *
 *  - a run's transcript opens on its system instructions and the message that launched it:
 *    every step recorded before the runner's first `user` message (the launch's warnings, a tool
 *    source's) is held and stored right after it, in the order it came;
 *  - each assistant message is stored through the run's live channel
 *    (`TranscriptLiveHost.storeMessage`).
 */

import type { EventReceipt } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { TRANSCRIPT_ENTRY_EVENT, transcriptEntryEvent } from "@appstrate/afps-runtime/events";
import type { TerminalRunResult } from "@appstrate/afps-runtime/runner";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  emitThrough,
  reportDropped,
  type InProcessEventSink,
} from "../run-loop/in-process-sink.ts";
import type { TranscriptLiveHost } from "../transcript-live.ts";
import type { TranscriptStep } from "../state/transcript.ts";

export interface OrderedRunSink extends InProcessEventSink {
  /** Stores the steps still held (no launch message was ever recorded). Idempotent. */
  flushHeld(): Promise<void>;
}

/** The entry an event carries, unvalidated: the store validates it. */
function entryOf(event: RunEvent): TranscriptEntryBody | null {
  return event.type === TRANSCRIPT_ENTRY_EVENT ? (event.entry as TranscriptEntryBody) : null;
}

export function orderedRunSink(
  opened: InProcessEventSink,
  runId: string,
  { launchSteps = [], live }: { launchSteps?: readonly TranscriptStep[]; live: TranscriptLiveHost },
): OrderedRunSink {
  let held: RunEvent[] | null = launchSteps.map((step) => transcriptEntryEvent(runId, step));

  /** Store the held steps, in order, once (each write is started before this returns). */
  const flushHeld = async (): Promise<void> => {
    if (!held) return;
    const steps = held;
    held = null;
    await Promise.all(
      steps.map((step) => opened.handle(step).catch(reportDropped(runId, step.type))),
    );
  };

  const handle = (event: RunEvent): Promise<EventReceipt | void> => {
    const entry = entryOf(event);
    if (held && entry?.kind === "step") {
      held.push(event);
      return Promise.resolve();
    }
    if (held && entry?.kind === "message" && entry.role === "user") {
      const stored = opened.handle(event);
      void flushHeld();
      return stored;
    }
    if (entry?.kind === "message" && entry.role === "assistant") {
      return live.storeMessage(entry, (keyed) => opened.handle({ ...event, entry: keyed }));
    }
    return opened.handle(event);
  };

  return {
    handle,
    flushHeld,
    drain: opened.drain,
    async finalize(result: TerminalRunResult) {
      await flushHeld();
      await opened.finalize(result);
    },
    emit: emitThrough(runId, handle),
  };
}
