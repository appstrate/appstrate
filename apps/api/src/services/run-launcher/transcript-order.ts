// SPDX-License-Identifier: Apache-2.0

/**
 * The in-process run's sink, as its transcript needs it:
 *
 *  - a run's transcript opens on its system instructions and the message that launched it:
 *    every step recorded before the runner's first `user` message (the launch's warnings, a tool
 *    source's) is held and stored right after it, in the order it came;
 *  - each assistant message the loop streamed live is stored with the key its pieces streamed
 *    under (`message`), which retires the message in progress for a subscriber, and announced
 *    `settled` once the store answered, stored or not.
 */

import type { EventReceipt } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { TRANSCRIPT_ENTRY_EVENT, transcriptEntryEvent } from "@appstrate/afps-runtime/events";
import type { TerminalRunResult } from "@appstrate/afps-runtime/runner";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { getErrorMessage } from "@appstrate/core/errors";
import { ApiError } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import type { InProcessEventSink } from "../run-loop/in-process-sink.ts";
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
  options: { launchSteps?: readonly TranscriptStep[]; live?: TranscriptLiveHost | null } = {},
): OrderedRunSink {
  const live = options.live ?? null;
  let held: RunEvent[] | null = (options.launchSteps ?? []).map((step) =>
    transcriptEntryEvent(runId, step),
  );

  /** A write the sink refused: at debug once the run is closed (410), else a warning. */
  const report = (event: RunEvent) => (err: unknown) => {
    const closed = err instanceof ApiError && err.status === 410;
    logger[closed ? "debug" : "warn"]("in-process sink dropped an event", {
      runId,
      eventType: event.type,
      error: getErrorMessage(err),
    });
  };

  /** Store the held steps, in order, once (each write is started before this returns). */
  const flushHeld = async (): Promise<void> => {
    if (!held) return;
    const steps = held;
    held = null;
    await Promise.all(steps.map((step) => opened.handle(step).catch(report(step))));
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
    if (live && entry?.kind === "message" && entry.role === "assistant") {
      const key = live.endMessage();
      const stored = opened.handle(key ? { ...event, entry: { ...entry, message: key } } : event);
      // Settled whatever the store answered: a message that failed to store has no entry to
      // retire it, and its bubble must not stay.
      if (key)
        void stored.then(
          () => live.settled(key),
          () => live.settled(key),
        );
      return stored;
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
    emit(event) {
      const timestamp = typeof event.timestamp === "number" ? event.timestamp : Date.now();
      const full = { ...event, runId, timestamp } as RunEvent;
      handle(full).catch(report(full));
    },
  };
}
