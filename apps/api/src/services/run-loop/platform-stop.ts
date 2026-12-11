// SPDX-License-Identifier: Apache-2.0

/**
 * What a stopping platform process does about the run loops it hosts.
 *
 * Admission closes first (the shutdown gate) and the loops in flight keep running, model calls
 * included, for the existing shutdown wait. Whatever is still hosted when the wait ends, and
 * whatever still waits at the run gate, is finalised as `failed` with
 * {@link PLATFORM_STOPPED_RUN_ERROR}: nothing else could ever finalise it, since no other
 * process holds its loop. The stop of every such run's sandbox is sent at the same moment, by id,
 * independently of the finalisation: a run finalised is terminal, so no boot pass looks at it
 * again, and its sandbox (which holds credentials) must not depend on the finalisation's pace to
 * be stopped. A stop that did not complete is left to the sandbox reconciler and the sidecar's own
 * deadline, and named in the log. Only then is the sandbox backend shut down.
 */

import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { parseBearer } from "@appstrate/core/bearer";
import { getErrorMessage } from "@appstrate/core/errors";
import { RUN_LLM_PROXY_MOUNT } from "@appstrate/runner-pi";
import { logger } from "../../lib/logger.ts";
import { bounded } from "../../lib/bounded.ts";
import { parseSignedToken } from "../../lib/run-token.ts";
import { synthesiseFinalize } from "../run-event-ingestion.ts";
import { abortLocalRun, isHostedRun, listHostedRuns } from "../run-tracker.ts";
import { stopWorkloadAndWait } from "../stop-workload.ts";
import { getSandboxBackend } from "../orchestrator/sandbox-backends.ts";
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

/**
 * Finalises a run the boot's orphan pass found open, whose loop no live process holds: its
 * sandbox, when the instance has a sandbox backend, is stopped by id first (bounded, never
 * throws), then the run is failed with {@link PLATFORM_STOPPED_RUN_ERROR}.
 */
export async function finalizeOrphanRun(runId: string): Promise<void> {
  await stopWorkloadAndWait(runId);
  await finalizeCutRun(runId, PLATFORM_STOPPED_RUN_ERROR);
}

/** Bound on the finalisation, which runs after the shutdown wait and inside its deadline. */
export const PLATFORM_STOP_FINALIZE_TIMEOUT_MS = 10_000;

const FINALIZE_CONCURRENCY = 6;
/** Sandbox stops in flight at once: engine calls (a container stop and its network's removal). */
const STOP_CONCURRENCY = 16;

export interface PlatformStopDeps {
  hostedRuns: () => string[];
  queuedRuns: () => string[];
  finalize: (runId: string) => Promise<void>;
  abort: (runId: string) => void;
  /** Stops the run's sandbox by id; resolves once it is stopped (no sandbox: at once). */
  stopSandbox: (runId: string) => Promise<unknown>;
  shutdownBackend: () => Promise<void>;
  timeoutMs: number;
}

/** What {@link finalizeHostedRunsOnStop} did. */
export interface PlatformStopReport {
  /** Runs that went through the finalisation without error. */
  finalized: number;
  /** Runs among them whose sandbox stop failed or had not completed within the bound. */
  unstopped: string[];
}

const defaultDeps: PlatformStopDeps = {
  hostedRuns: listHostedRuns,
  queuedRuns: sealRunGate,
  finalize: (runId) => finalizeCutRun(runId, PLATFORM_STOPPED_RUN_ERROR),
  abort: abortLocalRun,
  stopSandbox: async (runId) => {
    await getSandboxBackend()?.stopSandbox(runId);
  },
  shutdownBackend: async () => {
    await getSandboxBackend()?.shutdown();
  },
  timeoutMs: PLATFORM_STOP_FINALIZE_TIMEOUT_MS,
};

/**
 * Stops the sandbox of every run this process hosts or queues and, at the same time, finalises
 * each run, within `timeoutMs`; then shuts the sandbox backend down. A run that ended meanwhile
 * is left as it ended (the finalize CAS on `sink_closed_at`). A run finalised whose sandbox stop
 * did not complete is logged at error, by id, and reported.
 */
export async function finalizeHostedRunsOnStop(
  overrides: Partial<PlatformStopDeps> = {},
): Promise<PlatformStopReport> {
  const deps: PlatformStopDeps = { ...defaultDeps, ...overrides };
  const runIds = [...new Set([...deps.hostedRuns(), ...deps.queuedRuns()])];
  const finalized: string[] = [];
  const stopped = new Set<string>();
  if (runIds.length > 0) {
    logger.warn("Finalising the runs this process still hosts", { count: runIds.length });
    const stops = mapWithConcurrency(runIds, STOP_CONCURRENCY, async (runId) => {
      try {
        await deps.stopSandbox(runId);
        stopped.add(runId);
      } catch (err) {
        logger.warn("Could not stop a hosted run's sandbox at stop", {
          runId,
          error: getErrorMessage(err),
        });
      }
    });
    // Finalise before aborting: an aborted loop could otherwise race its own terminal in and
    // replace the error that says what happened.
    const finalisation = mapWithConcurrency(runIds, FINALIZE_CONCURRENCY, async (runId) => {
      try {
        await deps.finalize(runId);
        finalized.push(runId);
      } catch (err) {
        logger.warn("Could not finalise a hosted run at stop", {
          runId,
          error: getErrorMessage(err),
        });
      }
      deps.abort(runId);
    });
    const outcome = await bounded(Promise.all([stops, finalisation]), deps.timeoutMs);
    if (outcome === "timeout") {
      logger.warn("Hosted run finalisation timed out", {
        finalized: finalized.length,
        stopped: stopped.size,
        total: runIds.length,
        timeoutMs: deps.timeoutMs,
      });
    }
  }
  const unstopped = finalized.filter((runId) => !stopped.has(runId));
  if (unstopped.length > 0) {
    logger.error(
      "Runs finalised at stop whose sandbox stop did not complete: the sandbox reconciler and each sidecar's own deadline stop them",
      { count: unstopped.length, runIds: unstopped },
    );
  }
  await deps.shutdownBackend();
  return { finalized: finalized.length, unstopped };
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
