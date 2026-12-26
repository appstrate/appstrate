// SPDX-License-Identifier: Apache-2.0

import type { RunIntegrationUnbound } from "@appstrate/core/integration";
import { logger } from "../../lib/logger.ts";
import type { LoadedPackage } from "../../types/index.ts";
import { isChatMessage } from "../chat-messages/is-chat-message.ts";
import { updateRun } from "../state/runs.ts";
import type { TranscriptStep } from "../state/transcript.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import type { AppstrateRunPlan } from "./types.ts";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import { runAgentInProcess, type InProcessRunDeps, type InProcessRunResult } from "./in-process.ts";
import { localSpecs } from "./prompt-builder.ts";
import { trackRun, untrackRun } from "../run-tracker.ts";
import { emitEvent } from "../../lib/modules/module-loader.ts";
import { isInlineShadowPackageId } from "../inline-shadow-package.ts";
import { synthesiseFinalize } from "../run-event-ingestion.ts";
import { runWithSpan } from "@appstrate/core/telemetry";
import type { SharedSandbox } from "../run-loop/shared-sandbox.ts";
import type { HostedRunTreeScope } from "../run-tree.ts";
import type { RunContinuation } from "../run-continuation.ts";

// --- Background run (decoupled from client) ---

export interface ExecuteAgentInBackgroundInput {
  runId: string;
  orgId: string;
  spaceId: string;
  agent: LoadedPackage;
  context: ExecutionContext;
  plan: AppstrateRunPlan;
  /** `runs.integrations_unbound`, forwarded on the `started` event; omitted when not recorded. */
  integrationsUnbound?: RunIntegrationUnbound[];
  payerUserId: string | null;
  launchChild: HostedRunTreeScope["launchChild"];
  /** What a child launched `shared` is offered: its sandbox, or, needing none, its children's. */
  sharedSandbox?: SharedSandbox;
  deadlineAt?: number;
  /** The launch's `warning` steps, stored right after the message that launches the run. */
  launchSteps?: readonly TranscriptStep[];
  /** The conversation the run continues: what its loop starts from. */
  continuation?: RunContinuation;
  /**
   * Grace (ms) added to `plan.timeout` for the platform's safety net. Production leaves this
   * unset (the runner owns the primary, boot-excluded budget; the platform default folds in the
   * sandbox's start). Tests inject `0` to exercise the net at the budget itself.
   */
  timeoutBootGraceMs?: number;
  /** Test seams of the in-process executor; production leaves this unset. */
  inProcess?: InProcessRunDeps;
}

/**
 * Drive a run's loop through its lifecycle. This function is pure orchestration — no DB writes
 * beyond the initial `running` flip + the terminal synthesis when the loop does not finalise
 * the run itself.
 *
 * Events and state go through the run's ingestion, converging on `finalizeRun`. The only state
 * this function owns is the abort controller (`abortRun`), aborted by the cancel route, the
 * stall watchdog and the platform's stop: it ends the loop and its sandbox, and whoever aborted
 * writes the terminal.
 *
 * The body runs inside the `appstrate.run.execute` span, parented from the launching request's
 * trace. The span is a true no-op when observability is disabled.
 */
export async function executeAgentInBackground(
  input: ExecuteAgentInBackgroundInput,
): Promise<void> {
  await runWithSpan(
    "appstrate.run.execute",
    {
      traceparent: input.context.traceparent,
      attributes: {
        "appstrate.run.id": input.runId,
        "appstrate.org.id": input.orgId,
        "appstrate.space.id": input.spaceId,
        "appstrate.package.id": input.agent.id,
      },
    },
    () => executeAgentInBackgroundImpl(input),
  );
}

async function executeAgentInBackgroundImpl(input: ExecuteAgentInBackgroundInput): Promise<void> {
  const { runId, orgId, spaceId, agent, context, plan } = input;

  const scope = { orgId, spaceId };
  const startTime = Date.now();
  const controller = trackRun(runId);
  const { signal } = controller;
  const packageEphemeral = isInlineShadowPackageId(agent.id);

  // pending → running is the ONE lifecycle transition the platform still owns (the runner
  // cannot announce itself running: it does not know when the server accepted its first
  // event). Everything terminal flows through finalizeRun. False when the flip wrote nothing
  // (a cancel or the watchdog finalised the run first): nothing is announced, and the caller
  // starts no workload.
  const start = async (): Promise<boolean> => {
    const started = await updateRun(scope, runId, { status: "running" });
    if (!started) {
      logger.info("run finalised before its flip to running — not started", { runId });
      return false;
    }
    // Platform-owned latency before the runner takes over: entry → running flip.
    logger.info("run flipped to running", { runId, flipMs: Date.now() - startTime });
    void emitEvent("onRunStatusChange", {
      orgId,
      runId,
      packageId: agent.id,
      spaceId,
      status: "started",
      packageEphemeral,
      ...(isChatMessage(started) ? { messageSessionId: started.messageSessionId } : {}),
      ...(input.integrationsUnbound ? { integrationsUnbound: input.integrationsUnbound } : {}),
    });
    return true;
  };
  const timeoutGrace =
    input.timeoutBootGraceMs !== undefined ? { timeoutBootGraceMs: input.timeoutBootGraceMs } : {};

  let leaveSandbox: (() => void) | null = null;
  try {
    if (input.sharedSandbox && localSpecs(plan).length > 0) {
      // From before its loop starts until its terminal is written, the sandbox's owner ends it.
      leaveSandbox = await input.sharedSandbox.join(runId);
      if (!leaveSandbox) return;
    }
    let lifecycle: InProcessRunResult;
    try {
      // The run flips to running once it holds a slot of the run gate.
      lifecycle = await runAgentInProcess({
        runId,
        orgId,
        spaceId,
        context,
        plan,
        signal,
        start,
        payerUserId: input.payerUserId,
        launchChild: input.launchChild,
        ...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
        ...(input.sharedSandbox ? { sharedSandbox: input.sharedSandbox } : {}),
        ...(input.launchSteps ? { launchSteps: input.launchSteps } : {}),
        ...(input.continuation ? { continuation: input.continuation } : {}),
        ...timeoutGrace,
        ...(input.inProcess ? { deps: input.inProcess } : {}),
      });
    } catch (err) {
      // An infrastructure failure (a sandbox that did not start, a required integration that
      // did not start, ...) before the runner finished. On an aborted signal the aborter
      // owns the terminal — we only synthesise a terminal failure for genuine errors.
      if (signal.aborted) return;
      // The stack stays in this process's log: a run's error is read by its tenant.
      const message = getErrorMessage(err);
      logger.error("run executor threw — synthesising failed terminal", {
        runId,
        error: message,
        stack: err instanceof Error ? err.stack : undefined,
      });
      await synthesiseFinalize(runId, {
        status: "failed",
        error: { message },
        durationMs: Date.now() - startTime,
      });
      return;
    }

    // The loop ended. If it finalised the run, our synthesis is a CAS no-op. If it didn't
    // (timeout), we fill in the terminal state the platform observed — except on an aborted stop.
    if (lifecycle.stopRequested) {
      // Aborted: the aborter owns the terminal — the cancel route writes
      // `cancelled`, the stall watchdog `failed`. Nothing to do here.
      return;
    }

    if (lifecycle.timedOut) {
      const { afterSeconds } = lifecycle.timedOut;
      await synthesiseFinalize(runId, {
        status: "timeout",
        error: {
          message: afterSeconds
            ? `Run timed out after ${afterSeconds}s`
            : "Run timed out before it started: the run that launched it is about to time out",
        },
        durationMs: Date.now() - startTime,
      });
      return;
    }

    // The loop ran to its end and finalised the run; the CAS makes this a no-op then.
    await synthesiseFinalize(runId, {
      status: "success",
      durationMs: Date.now() - startTime,
    });
  } catch (err) {
    if (signal.aborted) return;
    const message = err instanceof Error ? err.message : "Unknown error";
    logger.error("Unhandled error in executeAgentInBackground", {
      runId,
      error: message,
      stack: err instanceof Error ? err.stack : undefined,
    });
    await synthesiseFinalize(runId, {
      status: "failed",
      error: { message },
      durationMs: Date.now() - startTime,
    });
  } finally {
    leaveSandbox?.();
    untrackRun(runId);
  }
}
