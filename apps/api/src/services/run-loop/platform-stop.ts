// SPDX-License-Identifier: Apache-2.0

/**
 * What a stopping platform process does about the run loops it hosts.
 *
 * Admission closes first (the shutdown gate) and the loops in flight keep running, model calls
 * included, for the existing shutdown wait. Whatever is still hosted when the wait ends, and
 * whatever still waits at the run gate, is finalised as `failed` with
 * {@link PLATFORM_STOPPED_RUN_ERROR}: nothing else could ever finalise it, since no other
 * process holds its loop. Only then is the sandbox backend shut down, so the stop of each run's
 * sandbox still reaches it.
 */

import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { parseBearer } from "@appstrate/core/bearer";
import { getErrorMessage } from "@appstrate/core/errors";
import { RUN_LLM_PROXY_MOUNT } from "@appstrate/runner-pi";
import { logger } from "../../lib/logger.ts";
import { parseSignedToken } from "../../lib/run-token.ts";
import { synthesiseFinalize } from "../run-event-ingestion.ts";
import { abortLocalRun, isHostedRun, listHostedRuns } from "../run-tracker.ts";
import { stopWorkloadAndWait } from "../stop-workload.ts";
import { getOrchestrator } from "../orchestrator/index.ts";
import { sealRunGate } from "./run-gate.ts";

/**
 * The error of a run cut short because the platform process stopped: written by its own shutdown
 * and by the next boot's orphan pass, so a cut run reads apart from a run that failed by itself.
 * The watchdog does not write it: a hosted loop whose process died is failed with the watchdog's
 * own stall or boot-deadline wording.
 */
export const PLATFORM_STOPPED_RUN_ERROR =
  "The platform stopped before this run finished. Please retry.";

/**
 * The error of a run that waited at the run gate for `RUN_BOOT_DEADLINE_SECONDS` without getting
 * a slot: written by the gate holding it, which then takes it out of the queue unstarted.
 */
export const RUN_CAPACITY_TIMEOUT_ERROR =
  "No run capacity became available on the platform within the run's boot deadline. Please retry.";

/** Finalises as failed a run the platform cuts before its loop could end it. Idempotent (CAS). */
export function finalizeCutRun(runId: string, message: string): Promise<void> {
  return synthesiseFinalize(runId, { status: "failed", error: { message } });
}

/** Bound on the finalisation, which runs after the shutdown wait and inside its deadline. */
export const PLATFORM_STOP_FINALIZE_TIMEOUT_MS = 10_000;

const FINALIZE_CONCURRENCY = 6;

export interface PlatformStopDeps {
  hostedRuns: () => string[];
  queuedRuns: () => string[];
  finalize: (runId: string) => Promise<void>;
  abort: (runId: string) => void;
  stopSandbox: (runId: string) => Promise<unknown>;
  shutdownBackend: () => Promise<void>;
  timeoutMs: number;
}

const defaultDeps: PlatformStopDeps = {
  hostedRuns: listHostedRuns,
  queuedRuns: sealRunGate,
  finalize: (runId) => finalizeCutRun(runId, PLATFORM_STOPPED_RUN_ERROR),
  abort: abortLocalRun,
  stopSandbox: (runId) => stopWorkloadAndWait(runId),
  shutdownBackend: () => getOrchestrator().shutdown(),
  timeoutMs: PLATFORM_STOP_FINALIZE_TIMEOUT_MS,
};

/**
 * Finalises every run this process hosts or queues, then shuts the sandbox backend down.
 * Returns how many runs went through the finalisation without error; a run among them that
 * ended meanwhile is left as it ended (the finalize CAS on `sink_closed_at`).
 */
export async function finalizeHostedRunsOnStop(
  overrides: Partial<PlatformStopDeps> = {},
): Promise<number> {
  const deps: PlatformStopDeps = { ...defaultDeps, ...overrides };
  const runIds = [...new Set([...deps.hostedRuns(), ...deps.queuedRuns()])];
  let finalized = 0;
  if (runIds.length > 0) {
    logger.warn("Finalising the runs this process still hosts", { count: runIds.length });
    // Finalise before aborting: an aborted loop could otherwise race its own terminal in and
    // replace the error that says what happened.
    const work = mapWithConcurrency(runIds, FINALIZE_CONCURRENCY, async (runId) => {
      try {
        await deps.finalize(runId);
        finalized++;
      } catch (err) {
        logger.warn("Could not finalise a hosted run at stop", {
          runId,
          error: getErrorMessage(err),
        });
      }
      deps.abort(runId);
      await deps.stopSandbox(runId).catch((err) => {
        logger.warn("Could not stop a hosted run's sandbox at stop", {
          runId,
          error: getErrorMessage(err),
        });
      });
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      work.then(() => false),
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), deps.timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      logger.warn("Hosted run finalisation timed out", {
        finalized,
        total: runIds.length,
        timeoutMs: deps.timeoutMs,
      });
    }
  }
  await deps.shutdownBackend();
  return finalized;
}

/**
 * Whether a request reaches the run LLM proxy with the run token of a loop this process hosts:
 * the one mutating request the shutdown gate lets through, so a hosted loop can still call its
 * model during the wait. The token's signature is checked here; the proxy re-verifies it
 * against the run row.
 */
export function isHostedLoopInference(
  method: string,
  path: string,
  authorization: string | undefined,
): boolean {
  if (method !== "POST" || !path.startsWith(`${RUN_LLM_PROXY_MOUNT}/`)) return false;
  const token = parseBearer(authorization);
  const runId = token === null ? null : parseSignedToken(token);
  return runId !== null && isHostedRun(runId);
}
