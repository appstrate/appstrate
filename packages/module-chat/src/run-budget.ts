// SPDX-License-Identifier: Apache-2.0

/**
 * Turn-budget propagation for `run_and_wait`, consumed by
 * `pi-chat/mcp-tools.ts`.
 *
 * The defect this closes: `RUN_AND_WAIT_MAX_MS` is 30 minutes and the chat
 * never passed `maxMs`, so a tool call was allowed to wait THREE TIMES longer
 * than the 10-minute turn hosting it. Measured consequence: a run launched at
 * T+9:38 of a 10-minute turn, the turn died 22 s later, the run succeeded 2
 * minutes after that and its output was orphaned — 4.68 USD for nothing.
 *
 * The fix is canonical deadline propagation: an ABSOLUTE deadline timestamp
 * descends into the call, each callee derives its own remaining slice
 * ({@link computeTurnRunBudget}), the whole subtree dies at the same instant,
 * and a call whose remaining budget is obviously insufficient is REFUSED rather
 * than launched to be thrown away.
 *
 * A refusal is NOT a failure: no run row is created, nothing is billed, and the
 * result the model reads is a plain (non-error) payload saying so explicitly.
 */

import {
  CHAT_LAUNCH_THRESHOLD_MS,
  CHAT_MIN_RUN_BUDGET_MS,
  CHAT_TURN_SAFETY_MARGIN_MS,
  computeTurnRunBudget,
  formatBudgetDuration,
} from "@appstrate/core/chat-turn-metadata";
import {
  runAndWaitStepsWithFiles,
  type RunAndWaitClientOptions,
  type RunAndWaitStep,
} from "@appstrate/core/run-and-wait-client";
import { logger } from "./logger.ts";

/** The turn's time budget, as seen by a tool call inside it. */
interface TurnBudgetContext {
  /** Absolute wall-clock instant the turn ends (`turnStart + CHAT_TURN_DEADLINE_MS`). */
  turnDeadlineAt: number;
  /** Chat session the turn belongs to, for the refusal's log line. Null on an ephemeral turn. */
  chatSessionId?: string | null;
  /** Clock seam (tests inject a fixed now). */
  now?: () => number;
}

/** Minimal logger seam so the decision stays testable without `mock.module()`. */
export interface BudgetLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

type RunBudgetDecision =
  { launch: true; maxMs: number } | { launch: false; payload: Record<string, unknown> };

/**
 * Decide whether a run may be launched inside the remaining turn budget, and
 * with how much time. The refusal payload is deliberately shaped so the model
 * cannot confuse it with a run failure: `launched:false` + a stable `reason`,
 * no `error`/`status` field, and the step is never flagged `isError`.
 */
export function decideRunAndWaitBudget(
  ctx: TurnBudgetContext,
  log: BudgetLogger = logger,
): RunBudgetDecision {
  const now = (ctx.now ?? Date.now)();
  const budget = computeTurnRunBudget(ctx.turnDeadlineAt, now);

  if (!budget.launchable) {
    log.warn("chat run_and_wait refused — insufficient turn budget", {
      chatSessionId: ctx.chatSessionId ?? null,
      remainingMs: budget.remainingMs,
      runBudgetMs: budget.maxMs,
      minRunBudgetMs: CHAT_MIN_RUN_BUDGET_MS,
    });
    return {
      launch: false,
      payload: {
        launched: false,
        reason: "insufficient_turn_budget",
        remaining_ms: budget.remainingMs,
        run_budget_ms: budget.maxMs,
        min_run_budget_ms: CHAT_MIN_RUN_BUDGET_MS,
        message:
          `No run was launched: this turn has ${formatBudgetDuration(budget.remainingMs)} left, ` +
          `and a launch needs ${formatBudgetDuration(CHAT_LAUNCH_THRESHOLD_MS)} — the ` +
          `${formatBudgetDuration(CHAT_MIN_RUN_BUDGET_MS)} a run needs, plus the ` +
          `${formatBudgetDuration(CHAT_TURN_SAFETY_MARGIN_MS)} reserved for your closing reply. ` +
          `Nothing was created and nothing was spent — this is not a ` +
          `failure. Summarise the work already done in your reply now, and tell the user to ` +
          `send a message so this run can be relaunched at the start of the next turn.`,
      },
    };
  }

  // Past the floor there is exactly one outcome and no middle tier: the launch
  // is granted, silently. A "tight budget" warn used to sit here, keyed on a
  // 3-minute threshold nothing derived and nothing consumed — no alert, no
  // dashboard, no runbook — and it could not have fired on the incident above
  // this file documents (22 s left is a refusal, not a warn).
  return { launch: true, maxMs: budget.maxMs };
}

/**
 * {@link runAndWaitStepsWithFiles}, bounded by the hosting turn's deadline.
 * The chat's `run_and_wait` calls THIS — the gate and the `maxMs` derivation
 * exist once. The run records its launching conversation itself, at creation,
 * from the dispatch's origin (`launch-origin.ts`).
 *
 * `steps` is injected (production default) so the budget can be asserted in a
 * unit test without stubbing modules.
 */
export async function* runAndWaitStepsWithinTurnBudget(
  rawArgs: unknown,
  opts: Omit<RunAndWaitClientOptions, "maxMs"> & { budget: TurnBudgetContext },
  steps: typeof runAndWaitStepsWithFiles = runAndWaitStepsWithFiles,
): AsyncGenerator<RunAndWaitStep> {
  const { budget, ...clientOpts } = opts;
  const decision = decideRunAndWaitBudget(budget);
  if (!decision.launch) {
    // Returned BEFORE any HTTP call — no `runs` row, no cost, no orphan.
    yield { payload: decision.payload };
    return;
  }
  yield* steps(rawArgs, { ...clientOpts, maxMs: decision.maxMs });
}
