// SPDX-License-Identifier: Apache-2.0

/** Whether an agent can be written to, and whether the caller of a run's read may go on by a message. */

import type { Context } from "hono";
import { readAgentMessage } from "@appstrate/core/agent-message";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import type { EnrichedRun, RunQuestion } from "@appstrate/shared-types";
import type { AppEnv } from "../types/index.ts";
import { getActor } from "../lib/actor.ts";
import { ApiError } from "../lib/errors.ts";
import { agentExecutionBlock, assertDraftSelectorAllowed } from "../lib/package-access.ts";
import { takesMessages } from "../lib/run-exchange.ts";
import { continuesRun } from "../lib/run-visibility.ts";
import { recordedAgentManifest } from "./agent-version-resolver.ts";
import { messageRefusal } from "./message-refusal.ts";
import { getPackageSettingsInForce } from "./package-settings.ts";
import type { RequestedAgent } from "./request-resolution.ts";
import { isContextWhole } from "./run-continuation.ts";

/** For what the person has yet to write: every text is judged alike, but for its size. */
const A_TEXT = { text: "?" };

/**
 * Whether a launch would take a text for an agent. What else a new request requires, the caller can
 * give, but nobody what the space locks empty.
 */
export const agentTakesMessage = (
  requested: RequestedAgent,
  how: { newRequest: boolean; continuesRun: boolean },
): boolean => messageRefusal(requested, { message: A_TEXT, ...how }) === null;

/**
 * Who may, what the run waits for and what its agent takes: neither that it has ended nor that a
 * given message will pass. The run is judged first, then what its agent declares, for most reads to
 * cost next to nothing; then the rules a launch at the version that ran would refuse it under, those
 * of the exchange it would give back among them, once the run ended.
 */
export async function canMessage(
  c: Context<AppEnv>,
  run: EnrichedRun,
  question: RunQuestion | null,
  permissions: ReadonlySet<string>,
): Promise<boolean> {
  const actor = getActor(c);
  if (!takesMessages(actor, run) || !permissions.has("agents:run")) return false;
  if (run.answered && run.answered_by_run_id === null) return false;
  const waits = run.status === "input_required" && !run.answered;
  if (waits && !question?.can_answer) return false;

  const { packageId: id } = run;
  const scope = { orgId: run.orgId, spaceId: run.spaceId };
  const exchange = { id: run.id, exchangeId: run.exchange_id };
  try {
    const manifest = await recordedAgentManifest(run.orgId, id, run.version_ref);
    if (!manifest || !readAgentMessage(manifest)) return false;
    const [block, settings, whole] = await Promise.all([
      agentExecutionBlock(scope, id),
      getPackageSettingsInForce(scope, id),
      // One in progress may not have opened yet, and its launch judged what it continues.
      TERMINAL_RUN_STATUSES.has(run.status)
        ? isContextWhole(scope, exchange, (turn) => continuesRun(permissions, actor, turn))
        : true,
      assertDraftSelectorAllowed(c, id, run.version_ref, run.spaceId),
    ]);
    const requested = { agent: { id, manifest }, settings };
    return (
      block === null &&
      whole &&
      agentTakesMessage(requested, { newRequest: !waits, continuesRun: true })
    );
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) return false;
    throw err;
  }
}
