// SPDX-License-Identifier: Apache-2.0

import { closeDb } from "@appstrate/db/client";
import { logger } from "./logger.ts";
import { beginShutdownDrain, endShutdownDrain } from "../middleware/shutdown-gate.ts";
import { shutdownInfra } from "../infra/index.ts";
import { shutdownModules } from "./modules/module-loader.ts";
import { hasRedis } from "../infra/mode.ts";
import {
  getInFlightCount,
  waitForInFlight,
  stopCancelSubscriber,
} from "../services/run-tracker.ts";
import { shutdownScheduleWorker } from "../services/scheduler.ts";
import { shutdownInlineCompactionWorker } from "../services/inline-compaction.ts";
import { shutdownConnectionCallsRetentionWorker } from "../services/connection-calls-retention.ts";
import { shutdownPersonalSpaceSweeperWorker } from "../services/personal-space-sweeper.ts";
import { shutdownCredentialRefreshSweep } from "../services/credential-refresh-sweep.ts";
import { shutdownPairingCleanupWorker } from "../services/model-providers/pairing-cleanup-worker.ts";
import { stopModelCatalogSync } from "../services/model-catalog-sync.ts";
import { shutdownLlmUsageRetryWorker } from "../services/llm-usage-retry.ts";
import { drainAudits } from "../services/audit.ts";
import { drainProxyMetering } from "../services/llm-proxy/metering.ts";
import { stopRunWatchdog } from "../services/run-watchdog.ts";
import { stopRuntimeImageWarmer } from "../services/orchestrator/runtime-image-warmer.ts";
import { stopSandboxReconciler } from "../services/orchestrator/sandbox-reconciler.ts";
import {
  finalizeHostedRunsOnStop,
  PLATFORM_STOP_FINALIZE_TIMEOUT_MS,
} from "../services/run-loop/platform-stop.ts";
import { closeRunGate, runsWaitingAtRunGate } from "../services/run-loop/run-gate.ts";
import { stopUploadGc } from "../services/uploads.ts";
import { stopFileGc } from "../services/files.ts";
import { stopStorageDeletionWorker } from "../services/storage-deletion.ts";
import { shutdownTelemetry } from "@appstrate/core/telemetry";

const SHUTDOWN_TIMEOUT_MS = 30_000;
/** Cap on flushing tracked audit inserts (`services/audit.ts`) at shutdown. */
const AUDIT_DRAIN_TIMEOUT_MS = 5_000;

/**
 * Hard ceiling on the WHOLE shutdown sequence, not just the in-flight drain.
 *
 * Every step below is an unbounded `await` (BullMQ `close()` without `force`
 * waits for the job it is processing; `shutdownModules()` runs third-party
 * code; `shutdownTelemetry()` flushes over the network). Without a deadline a
 * single hung step means the connection teardown and `process.exit(0)` never
 * run, and the supervisor's SIGKILL is what actually ends the process.
 *
 * It leaves room for the in-flight wait, then the finalisation of the runs
 * this process still hosts, then 10s for the teardown that follows.
 *
 * Must stay BELOW the supervisor's stop grace period, otherwise it can never
 * fire. Every shipped compose file sets `stop_grace_period: 65s` on the
 * platform service for exactly this reason — Docker's default is 10s, which is
 * shorter than the drain above and is what made the teardown unreachable.
 * Operators running outside those compose files (k8s
 * `terminationGracePeriodSeconds`, systemd `TimeoutStopSec`) need the same
 * alignment.
 */
const SHUTDOWN_DEADLINE_MS = SHUTDOWN_TIMEOUT_MS + PLATFORM_STOP_FINALIZE_TIMEOUT_MS + 10_000;

interface RunDrainSteps {
  closeRunGate: () => void;
  stopScheduleWorker: () => Promise<void>;
  waitForRuns: () => Promise<void>;
  finalizeHostedRuns: () => Promise<unknown>;
  stopCancelSubscriber: () => Promise<void>;
}

/** The in-flight wait, then the LLM-proxy streams, both inside ONE window of `SHUTDOWN_TIMEOUT_MS`. */
async function waitForRunsAndProxy(): Promise<void> {
  const drainEndsAt = Date.now() + SHUTDOWN_TIMEOUT_MS;

  const inFlight = getInFlightCount();
  if (inFlight > 0) {
    logger.info("Waiting for in-flight runs", {
      count: inFlight,
      timeoutMs: SHUTDOWN_TIMEOUT_MS,
    });
    // A run waiting at the closed gate never starts: the finalisation after the wait takes it.
    const drained = await waitForInFlight(SHUTDOWN_TIMEOUT_MS, runsWaitingAtRunGate);
    if (!drained) {
      logger.warn("Shutdown timeout reached, forcing exit", {
        remaining: getInFlightCount(),
      });
    }
  }

  // LLM proxy streams and their usage rows, AFTER the runs: a run being
  // drained keeps opening streams until it ends, so an earlier drain could
  // observe an empty registry between two of its calls and report done.
  // Streams of other callers (API keys, chat) were open throughout and are
  // awaited here for whatever is left of the window.
  const proxy = await drainProxyMetering(Math.max(0, drainEndsAt - Date.now()));
  if (!proxy.drained) {
    logger.warn("Shutdown timeout reached with LLM proxy streams still open", {
      pending: proxy.pending,
    });
  }
}

/**
 * The runs' part of the shutdown, in its order. Exported for tests.
 *
 * Admission closes first: no queued run starts and no schedule fires only to be cut at the end
 * of the wait (a BullMQ fire left unclaimed stays in Redis for the next process). The cancel
 * subscriber stays up through the wait and the finalisation, so a cancel sent to another replica
 * still reaches a loop this process hosts while it drains. After the wait, not before, the
 * remaining runs are finalised and the sandbox backend is stopped: the backend serves the runs
 * that may still finish, and the finalisation stops each remaining run's sandbox through it.
 */
export async function drainRuns(overrides: Partial<RunDrainSteps> = {}): Promise<void> {
  const steps: RunDrainSteps = {
    closeRunGate,
    stopScheduleWorker: shutdownScheduleWorker,
    waitForRuns: waitForRunsAndProxy,
    finalizeHostedRuns: finalizeHostedRunsOnStop,
    stopCancelSubscriber,
    ...overrides,
  };
  steps.closeRunGate();
  logger.info("Shutting down schedule worker...");
  await steps.stopScheduleWorker();
  await steps.waitForRuns();
  logger.info("Finalising hosted runs, then stopping the sandbox backend...");
  await steps.finalizeHostedRuns();
  await steps.stopCancelSubscriber();
}

export function createShutdownHandler(): () => Promise<void> {
  let called = false;

  return async () => {
    if (called) return;
    called = true;
    // New work is refused from here; the runs waited for below keep being
    // served until `endShutdownDrain()` (`middleware/shutdown-gate.ts`).
    beginShutdownDrain();

    const deadline = setTimeout(() => {
      logger.error("Shutdown deadline exceeded — forcing exit", {
        deadlineMs: SHUTDOWN_DEADLINE_MS,
        inFlight: getInFlightCount(),
      });
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    // Never hold the event loop open on the timer itself: if every step
    // completes the process exits below anyway. `unref` only stops the timer
    // from KEEPING an idle loop alive — a loop hung on a pending await is not
    // idle, so the deadline still fires in the case it exists to cover.
    deadline.unref();

    logger.info("Shutdown initiated");
    stopUploadGc();
    stopFileGc();
    stopStorageDeletionWorker();
    // Before the runs' drain, which ends by shutting the sandbox backend down.
    await stopSandboxReconciler();
    await drainRuns();

    // Drain over: every run this process hosted has ended or been finalised
    // and its sandbox stopped, the sidecars' last reports included. A remote
    // run, whose loop lives elsewhere, retries its sink against the successor.
    endShutdownDrain();

    logger.info("Stopping run watchdog...");
    await stopRunWatchdog();

    // The pin containers themselves are durable and deliberately survive
    // this process — only the sweep timer stops.
    stopRuntimeImageWarmer();

    logger.info("Shutting down inline compaction worker...");
    await shutdownInlineCompactionWorker();

    logger.info("Shutting down personal-space sweeper...");
    await shutdownPersonalSpaceSweeperWorker();

    logger.info("Shutting down call journal retention worker...");
    await shutdownConnectionCallsRetentionWorker();

    logger.info("Shutting down credential refresh sweep...");
    await shutdownCredentialRefreshSweep();

    logger.info("Shutting down OAuth model pairing cleanup worker...");
    await shutdownPairingCleanupWorker();
    stopModelCatalogSync();

    logger.info("Shutting down LLM usage retry worker...");
    await shutdownLlmUsageRetryWorker();

    // Audit inserts are taken off the response path (the MCP router hands
    // them to `trackAudit` instead of awaiting them), so the trail's
    // survival across a recycle is guaranteed HERE: after in-flight runs and
    // workers (nothing new is being audited), before the modules and the DB
    // connection go away. Bounded — a wedged insert must not hold the
    // deadline hostage.
    logger.info("Draining pending audit inserts...");
    const audits = await drainAudits(AUDIT_DRAIN_TIMEOUT_MS);
    if (audits.drained) {
      logger.info("Audit inserts drained", { count: audits.pending });
    } else {
      logger.warn("Audit drain timed out — some audit rows may be lost", {
        pending: audits.pending,
        timeoutMs: AUDIT_DRAIN_TIMEOUT_MS,
      });
    }

    logger.info("Shutting down modules...");
    await shutdownModules();

    // Flush any buffered spans/metrics before the process exits. INVARIANT:
    // this runs AFTER in-flight runs are drained (above) and AFTER worker
    // shutdown, so the terminal-status counters + run-duration histograms those
    // paths emit are already recorded — and it is `await`ed, so the buffered
    // BatchSpanProcessor + PeriodicExportingMetricReader actually flush before
    // the DB/Redis teardown below races the event loop to exit. Keep this
    // ordering: flush last among the telemetry-producing teardown steps, but
    // before the connection close + `process.exit(0)`.
    await shutdownTelemetry();

    logger.info("Closing database and infrastructure connections...");
    await shutdownInfra();
    const closeOps: Promise<void>[] = [closeDb()];
    if (hasRedis()) {
      const { closeRedis } = await import("./redis.ts");
      closeOps.push(closeRedis());
    }
    await Promise.all(closeOps);

    clearTimeout(deadline);
    logger.info("Shutdown complete");
    process.exit(0);
  };
}
