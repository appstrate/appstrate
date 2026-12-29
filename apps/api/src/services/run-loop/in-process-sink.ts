// SPDX-License-Identifier: Apache-2.0

/**
 * The event sink of a run whose loop this process hosts: the envelopes the signed `HttpSink`
 * would POST, handed to the ingestion service the HTTP routes call (`ingestRunEvent`,
 * `finalizeRun`), with no HTTP and no signature in between.
 *
 * The guarantees are the routes' and the `HttpSink`'s: one sequence per event starting after the
 * run's last persisted one, a fresh message id per event for the replay check, the run's current
 * row judged before each attempt at one (as the route re-reads it per request), a transient failure
 * retried with the `HttpSink` schedule on the same sequence and id, and a finalize that closes
 * the sink once (the ingestion CAS on `sink_closed_at`). Events are ingested one at a time in
 * emission order, so a retried event holds the ones behind it. One refused for good holds nothing:
 * the next is stored over the gap, or the finalize states it (`TerminalRunResult.lastSequence`), and
 * the transcript says how many are missing.
 */

import type { EventReceipt, EventSink } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { TerminalRunResult } from "@appstrate/afps-runtime/runner";
import { DrizzleQueryError } from "drizzle-orm";
import { buildCloudEventEnvelope, type CloudEventEnvelope } from "@appstrate/afps-runtime/events";
import { SINK_EVENT_BACKOFF, SINK_EVENT_MAX_ATTEMPTS } from "@appstrate/afps-runtime/sinks";
import { computeBackoffDelayMs, isRetryableHttpStatus } from "@appstrate/afps-shared/backoff";
import type { RuntimeEventEmitter } from "@appstrate/runner-pi";
import { ApiError, gone, notFound } from "@appstrate/core/api-errors";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { getErrorMessage } from "@appstrate/core/errors";
import { logger } from "../../lib/logger.ts";
import type { RunSinkContext } from "../../types/run-sink.ts";
import { assertSinkOpen } from "../../lib/run-signature.ts";
import {
  finalizeRun,
  getRunSinkContext,
  ingestRunEvent,
  type BeforeEntry,
} from "../run-event-ingestion.ts";

export interface InProcessEventSink extends EventSink {
  /**
   * Rejects for an event that was not stored, which the sink has logged. `beforeEntry`: what the
   * event's entry settles, in its transaction (`IngestRunEventInput.beforeEntry`).
   */
  handle(event: RunEvent, beforeEntry?: BeforeEntry): Promise<EventReceipt | void>;
  /** `closing`: the entry a chat message's transcript ends on (`FinalizeRunInput.closing`). */
  finalize(result: TerminalRunResult, closing?: TranscriptEntryBody): Promise<void>;
  /** Fire-and-forget form for the runner's tools: never throws. */
  readonly emit: RuntimeEventEmitter;
  /** Resolves once every event handed to the sink so far was delivered or refused. */
  drain(): Promise<void>;
}

interface InProcessEventSinkOptions {
  /** Injection seam for tests. Defaults to {@link ingestRunEvent}. */
  readonly ingest?: typeof ingestRunEvent;
  /** Injection seam for tests: the wait between two attempts. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** A refusal the route would answer with a non-retryable status (410 among them) is final. */
function isRetryable(err: unknown): boolean {
  return !(err instanceof ApiError) || isRetryableHttpStatus(err.status);
}

/** `attemptOnce`, tried again on the `HttpSink` schedule while its failure may pass. */
export async function withSinkRetry<T>(
  attemptOnce: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await attemptOnce();
    } catch (err) {
      if (attempt >= SINK_EVENT_MAX_ATTEMPTS || !isRetryable(err)) throw err;
      await sleep(computeBackoffDelayMs(attempt, SINK_EVENT_BACKOFF));
    }
  }
}

/** A run that takes no more events: closed, whoever closed it, or deleted. */
export const isRunGone = (err: unknown): boolean =>
  err instanceof ApiError && (err.status === 410 || err.status === 404);

function reportLost(runId: string, eventType: string, sequence: number, err: unknown): void {
  // The message of a failed query quotes its parameters, the entry among them: its cause does not.
  const cause = err instanceof DrizzleQueryError ? (err.cause ?? "query failed") : err;
  logger[isRunGone(err) ? "debug" : "error"]("in-process sink lost an event", {
    runId,
    eventType,
    sequence,
    error: getErrorMessage(cause),
  });
}

/** `InProcessEventSink.emit` over a sink's `handle`. */
export const emitThrough =
  (runId: string, handle: InProcessEventSink["handle"]): RuntimeEventEmitter =>
  (event) => {
    const timestamp = typeof event.timestamp === "number" ? event.timestamp : Date.now();
    const full = { ...event, runId, timestamp } as RunEvent;
    handle(full).catch(() => {});
  };

/** Opens the sink of `runId` from its run row; a run that does not exist is a 404. */
export async function openInProcessEventSink(
  runId: string,
  options: InProcessEventSinkOptions = {},
): Promise<InProcessEventSink> {
  const ingest = options.ingest ?? ingestRunEvent;

  const currentRun = async (): Promise<RunSinkContext> => {
    const run = await getRunSinkContext(runId);
    if (!run) throw notFound(`run ${runId} not found`);
    return run;
  };

  const opened = await withSinkRetry(currentRun, options.sleep);
  let nextSequence = opened.lastEventSequence + 1;
  let finalized = false;
  let queue: Promise<unknown> = Promise.resolve();

  const deliver = async (
    event: RunEvent,
    sequence: number,
    beforeEntry: BeforeEntry | undefined,
  ): Promise<EventReceipt | void> => {
    if (finalized) {
      throw gone("run_sink_closed", `run ${runId} sink was closed by its own finalize`);
    }
    // One id for every attempt, as the HttpSink sends: a failed ingest releases its replay key.
    const id = crypto.randomUUID();
    // Through JSON, as the HTTP sink sends it: what is persisted is what a remote runner's
    // event would have carried, never a value JSON cannot represent.
    const envelope = JSON.parse(
      JSON.stringify(buildCloudEventEnvelope({ event, sequence, id, nowMs: Date.now() })),
    ) as CloudEventEnvelope;
    return withSinkRetry(async () => {
      const run = await currentRun();
      assertSinkOpen(run);
      const outcome = await ingest({ run, envelope, webhookId: id, inOrder: true, beforeEntry });
      return outcome.status === "persisted" ? outcome.receipt : undefined;
    }, options.sleep);
  };

  const handle: InProcessEventSink["handle"] = (event, beforeEntry) => {
    const sequence = nextSequence++;
    const done = queue.then(() => deliver(event, sequence, beforeEntry));
    queue = done.catch((err: unknown) => reportLost(runId, event.type, sequence, err));
    return done;
  };

  return {
    handle,
    drain: async () => {
      await queue;
    },
    async finalize(result: TerminalRunResult, closing?: TranscriptEntryBody) {
      const lastSequence = nextSequence - 1;
      await queue;
      finalized = true;
      await withSinkRetry(async () => {
        await finalizeRun({
          run: await currentRun(),
          result: { ...result, lastSequence },
          ...(closing ? { closing } : {}),
        });
      }, options.sleep);
    },
    emit: emitThrough(runId, handle),
  };
}
