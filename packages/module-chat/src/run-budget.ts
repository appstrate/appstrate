// SPDX-License-Identifier: Apache-2.0

/**
 * How long a run tool of a chat turn (`start_run`, `continue_run`) waits for its run: never past
 * the turn's deadline, less the reserve of the closing reply. The end of a run still going then
 * wakes the conversation (`run-wake.ts`), so a launch is never refused for lack of time.
 */

import { CHAT_TURN_SAFETY_MARGIN_MS } from "@appstrate/core/chat-turn-metadata";
import {
  startRunStepsWithFiles,
  takeStartRunWait,
  type StartRunClientOptions,
  type StartRunStep,
} from "@appstrate/core/start-run-client";

/** The turn's time budget, as seen by a tool call inside it. */
interface TurnBudgetContext {
  /** Absolute wall-clock instant the turn ends (`turnStart + CHAT_TURN_DEADLINE_MS`). */
  turnDeadlineAt: number;
  /** Clock seam (tests inject a fixed now). */
  now?: () => number;
}

/**
 * {@link startRunStepsWithFiles}, waiting what the turn has left, or the shorter `wait` the model
 * asked for.
 *
 * `steps` is injected (production default) so the budget can be asserted in a
 * unit test without stubbing modules.
 */
export async function* startRunStepsWithinTurnBudget(
  rawArgs: unknown,
  opts: Omit<StartRunClientOptions, "maxMs"> & { budget: TurnBudgetContext },
  steps: typeof startRunStepsWithFiles = startRunStepsWithFiles,
): AsyncGenerator<StartRunStep> {
  const { budget, ...clientOpts } = opts;
  const call = takeStartRunWait(rawArgs);
  if (!call.ok) {
    yield call.step;
    return;
  }
  const left = budget.turnDeadlineAt - (budget.now ?? Date.now)() - CHAT_TURN_SAFETY_MARGIN_MS;
  const asked = call.waitSeconds === undefined ? Infinity : call.waitSeconds * 1000;
  yield* steps(call.args, { ...clientOpts, maxMs: Math.max(0, Math.min(left, asked)) });
}
