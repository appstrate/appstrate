// SPDX-License-Identifier: Apache-2.0

import type { ModelPayer } from "@appstrate/core/model-payer";
import type { RunIntegrationUnbound } from "@appstrate/core/integration";
import { logger } from "../../lib/logger.ts";
import type { LoadedPackage } from "../../types/index.ts";
import { updateRun, appendRunLog } from "../state/runs.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import type { AppstrateRunPlan } from "./types.ts";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import { runPlatformContainer } from "./pi.ts";
import type { PlatformContainerResult } from "./pi.ts";
import { runAgentInProcess, type InProcessRunDeps } from "./in-process.ts";
import type { RunOrchestrator } from "../orchestrator/index.ts";
import { trackRun, untrackRun } from "../run-tracker.ts";
import { emitEvent } from "../../lib/modules/module-loader.ts";
import { isInlineShadowPackageId } from "../inline-run.ts";
import { synthesiseFinalize } from "../run-event-ingestion.ts";
import type { SinkCredentials } from "../../lib/mint-sink-credentials.ts";
import { runWithSpan } from "@appstrate/core/telemetry";

// --- Background run (decoupled from client) ---

export interface ExecuteAgentInBackgroundInput {
  runId: string;
  orgId: string;
  spaceId: string;
  agent: LoadedPackage;
  context: ExecutionContext;
  plan: AppstrateRunPlan;
  agentPackage?: Buffer | null;
  modelSource?: ModelPayer;
  /** Sink credentials minted by `run-pipeline.ts` and persisted on the run row. */
  sinkCredentials: SinkCredentials;
  /** `runs.integrations_unbound`, forwarded on the `started` event; omitted when not recorded. */
  integrationsUnbound?: RunIntegrationUnbound[];
  /**
   * Injectable orchestrator — production leaves this unset and the
   * global singleton drives Docker. Tests inject a fake orchestrator to
   * exercise the lifecycle without a real container runtime.
   */
  orchestrator?: RunOrchestrator;
  /**
   * Grace (ms) added to `plan.timeout` for the platform's safety-net
   * container watchdog. Production leaves this unset (the runner owns the
   * primary, boot-excluded budget; the platform default folds in cold-start).
   * Tests inject `0` to exercise the net at the budget itself.
   */
  timeoutBootGraceMs?: number;
  /** Test seams of the in-process executor; production leaves this unset. */
  inProcess?: InProcessRunDeps;
}

/**
 * TRANSITIONAL — phase 3 deletes this rule with the container path. A run whose plan starts an
 * integration with a local source needs the container its runner spawns beside; any other run
 * executes its loop in this process.
 */
export function runsInProcess(plan: Pick<AppstrateRunPlan, "integrations">): boolean {
  return !(plan.integrations ?? []).some((spec) => spec.sourceKind === "local");
}

/**
 * Drive a platform-origin container through its lifecycle. This function is
 * pure orchestration — no DB writes beyond the initial `running` flip + the
 * terminal synthesis when the container doesn't finalise itself.
 *
 * All event + state persistence happens inside the container (via
 * {@link HttpSink}) or inside {@link finalizeRun} (the convergence
 * point). The only state this function owns is the in-process abort
 * controller (`abortRun`), aborted by the cancel route and the stall
 * watchdog: it stops the workload, and whoever aborted writes the terminal.
 *
 * The body runs inside the `appstrate.run.execute` span — parented from the
 * launching request's trace so the whole API→run→container path shares one
 * trace_id. The container's own outbound events are linked via the forwarded
 * traceparent (pi.ts). The span is a true no-op when observability is disabled.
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
  const {
    runId,
    orgId,
    spaceId,
    agent,
    context,
    plan,
    agentPackage,
    modelSource,
    sinkCredentials,
  } = input;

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
  const start = async (breadcrumb: string): Promise<boolean> => {
    if (!(await updateRun(scope, runId, { status: "running" }))) {
      logger.info("run finalised before its flip to running — not started", { runId });
      return false;
    }
    // Platform-owned latency before the runner takes over: entry → running flip.
    logger.info("run flipped to running", { runId, flipMs: Date.now() - startTime });
    // Streams live over the run_logs pg_notify → SSE path. Best-effort: a failed breadcrumb
    // must never fail the run.
    void appendRunLog(
      scope,
      runId,
      "progress",
      "progress",
      breadcrumb,
      { platform: true },
      "info",
    ).catch((err) => {
      logger.warn("failed to append platform progress log", {
        runId,
        breadcrumb,
        error: getErrorMessage(err),
      });
    });
    void emitEvent("onRunStatusChange", {
      orgId,
      runId,
      packageId: agent.id,
      spaceId,
      status: "started",
      packageEphemeral,
      ...(modelSource ? { modelSource } : {}),
      ...(input.integrationsUnbound ? { integrationsUnbound: input.integrationsUnbound } : {}),
    });
    return true;
  };
  const timeoutGrace =
    input.timeoutBootGraceMs !== undefined ? { timeoutBootGraceMs: input.timeoutBootGraceMs } : {};

  try {
    let lifecycle: PlatformContainerResult;
    try {
      if (runsInProcess(plan)) {
        // The run flips to running once it holds a slot of the run gate.
        lifecycle = await runAgentInProcess({
          runId,
          orgId,
          spaceId,
          context,
          plan,
          signal,
          start: () => start("loop starting"),
          ...timeoutGrace,
          ...(input.inProcess ? { deps: input.inProcess } : {}),
        });
      } else {
        // The containers are provisioned and spawned inside `runPlatformContainer`, which
        // records their spawn cost itself.
        if (!(await start("containers starting"))) return;
        lifecycle = await runPlatformContainer({
          runId,
          context,
          plan: { ...plan, agentPackage: agentPackage ?? undefined },
          sinkCredentials,
          signal,
          ...(input.orchestrator ? { orchestrator: input.orchestrator } : {}),
          ...timeoutGrace,
        });
      }
    } catch (err) {
      // An infrastructure failure (Docker unreachable, image missing, a required integration
      // that did not start, ...) before the runner finished. On an aborted signal the aborter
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

    // The runner ended. If it finalised itself, our synthesis is a CAS no-op. If it didn't
    // (crash, timeout), we fill in the terminal state the platform observed — except on an
    // aborted stop.
    if (lifecycle.stopRequested) {
      // Aborted: the aborter owns the terminal — the cancel route writes
      // `cancelled`, the stall watchdog `failed`. Nothing to do here.
      return;
    }

    if (lifecycle.timedOut) {
      await synthesiseFinalize(runId, {
        status: "timeout",
        error: { message: `Run timed out after ${plan.timeout}s` },
        durationMs: Date.now() - startTime,
      });
      return;
    }

    if (lifecycle.exitCode !== 0) {
      await synthesiseFinalize(runId, {
        status: "failed",
        error: {
          message: `Agent container exited with code ${lifecycle.exitCode}`,
        },
        durationMs: Date.now() - startTime,
      });
      return;
    }

    // Exit code 0 — the container ran to completion and should have
    // called finalize itself. Defensively synthesise success so a
    // container that forgot to finalise still reaches a terminal state;
    // the CAS makes this a no-op when the container did call finalize.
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
    untrackRun(runId);
  }
}
