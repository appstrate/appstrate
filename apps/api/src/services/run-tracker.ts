// SPDX-License-Identifier: Apache-2.0

// Tracks in-flight runs for graceful shutdown and platform-requested stops
// (cancel route, stall watchdog, a conversation's stop).
// Cross-instance abort signaling via PubSub adapter (Redis or local EventEmitter).

import { getPubSub } from "../infra/index.ts";
import { logger } from "../lib/logger.ts";
import { getErrorMessage } from "@appstrate/core/errors";

const CANCEL_CHANNEL = "runs:cancel";
const PUBLISH_MAX_RETRIES = 3;
const PUBLISH_BASE_DELAY_MS = 100;

const inFlight = new Map<string, AbortController>();
/**
 * The runs whose agent loop executes inside THIS process rather than on a remote
 * host. Only this process can keep such a run alive, so only it may vouch for it: the
 * platform stop finalises these, and the shutdown gate lets their model calls through.
 */
const hosted = new Map<string, Promise<void>>();
/** Closes a hosted run's sink from outside its loop, gives it time to store, answers its last sequence. */
type SettleSink = () => Promise<number>;
const sinks = new Map<string, SettleSink>();
/** Whoever stopped a loop closes its run after the release, the watchdog at worst. */
const SINK_KEPT_MS = 5 * 60_000;

export function trackRun(runId: string): AbortController {
  const controller = new AbortController();
  inFlight.set(runId, controller);
  return controller;
}

export function untrackRun(runId: string): void {
  inFlight.delete(runId);
}

/**
 * Records that this process hosts `runId`'s loop. Returns the idempotent unregister, called once
 * the loop has released everything it held.
 */
export function registerHostedRun(runId: string): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  hosted.set(runId, promise);
  return () => {
    if (hosted.get(runId) === promise) hosted.delete(runId);
    setTimeout(() => sinks.delete(runId), SINK_KEPT_MS).unref();
    resolve();
  };
}

export function registerHostedSink(runId: string, settle: SettleSink): void {
  sinks.set(runId, settle);
}

export async function settleHostedSink(runId: string): Promise<number | undefined> {
  return sinks.get(runId)?.();
}

/** Settles once the loop of `runId` this process hosts is released; undefined when it hosts none. */
export function hostedRunReleased(runId: string): Promise<void> | undefined {
  return hosted.get(runId);
}

export function listHostedRuns(): string[] {
  return [...hosted.keys()];
}

/** Aborts the run's signal in this process only, without asking the other instances. */
export function abortLocalRun(runId: string): void {
  inFlight.get(runId)?.abort();
}

export function abortRun(runId: string): void {
  // Local fast-path: abort immediately if running on this instance
  abortLocalRun(runId);
  publishCancel(runId);
}

/** Cross-instance: publishes the stop with linear backoff retry. */
function publishCancel(runId: string): void {
  publishCancelWithRetry(runId).catch((err) => {
    logger.error("Failed to publish abort after retries", {
      runId,
      retries: PUBLISH_MAX_RETRIES,
      error: getErrorMessage(err),
    });
  });
}

async function publishCancelWithRetry(runId: string): Promise<void> {
  const pubsub = await getPubSub();
  for (let attempt = 0; attempt < PUBLISH_MAX_RETRIES; attempt++) {
    try {
      await pubsub.publish(CANCEL_CHANNEL, runId);
      return;
    } catch (err) {
      if (attempt === PUBLISH_MAX_RETRIES - 1) throw err;
      logger.warn("Retrying abort publish", {
        runId,
        attempt: attempt + 1,
        error: getErrorMessage(err),
      });
      // Linear backoff: 100ms, 200ms, 300ms
      await new Promise((r) => setTimeout(r, PUBLISH_BASE_DELAY_MS * (attempt + 1)));
    }
  }
}

export function getInFlightCount(): number {
  return inFlight.size;
}

/** Subscribe to the cancel channel, so another instance can stop a run going here. */
export async function initCancelSubscriber(): Promise<void> {
  try {
    await (
      await getPubSub()
    ).subscribe(CANCEL_CHANNEL, (runId: string) => {
      const controller = inFlight.get(runId);
      // The channel also hands this instance its own stop requests, already applied when it
      // made them: only what still goes here is stopped by another instance's request.
      if (controller && !controller.signal.aborted) {
        logger.info("Aborting on a cross-instance stop request", { runId });
        controller.abort();
      }
    });
  } catch (err) {
    logger.error("Failed to subscribe to run cancel channel", {
      channel: CANCEL_CHANNEL,
      error: getErrorMessage(err),
    });
  }
}

/** Unsubscribe from the cancel channel. Call before draining in-flight runs during shutdown. */
export async function stopCancelSubscriber(): Promise<void> {
  try {
    await (await getPubSub()).unsubscribe(CANCEL_CHANNEL);
    logger.info("Unsubscribed from run cancel channel");
  } catch (err) {
    logger.warn("Error unsubscribing from cancel channel", {
      error: getErrorMessage(err),
    });
  }
}

/**
 * Wait for the in-flight runs to complete, up to timeoutMs. Returns true if all drained. The runs
 * `parked` names (waiting at the closed run gate, which will never start them) are not waited for:
 * the platform stop finalises them.
 */
export async function waitForInFlight(
  timeoutMs: number,
  parked: () => readonly string[] = () => [],
): Promise<boolean> {
  const running = () => {
    const skip = new Set(parked());
    let count = 0;
    for (const runId of inFlight.keys()) if (!skip.has(runId)) count++;
    return count;
  };
  const deadline = Date.now() + timeoutMs;
  const pollInterval = 500;

  while (running() > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }

  return running() === 0;
}
