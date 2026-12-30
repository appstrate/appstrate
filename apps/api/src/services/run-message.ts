// SPDX-License-Identifier: Apache-2.0

/** Whether an agent takes a message, and whether the caller of a run's read may send the next one. */

import type { Context } from "hono";
import type { SchemaWrapper } from "@appstrate/core/form";
import {
  missingRequiredFields,
  rawTextField,
  type AgentLaunchInput,
} from "@appstrate/core/input-resolution";
import { readAgentMessageField } from "@appstrate/core/validation";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import type { EnrichedRun, RunQuestion } from "@appstrate/shared-types";
import type { AgentManifest, AppEnv } from "../types/index.ts";
import { getActor } from "../lib/actor.ts";
import { ApiError } from "../lib/errors.ts";
import { agentExecutionBlock, assertDraftSelectorAllowed } from "../lib/package-access.ts";
import { takesMessages } from "../lib/run-conversation.ts";
import { continuesRun } from "../lib/run-visibility.ts";
import { recordedAgentManifest } from "./agent-version-resolver.ts";
import { inputInForce, readSettingLevels, type SettingLevels } from "./package-settings.ts";
import { isContextWhole } from "./run-continuation.ts";

/**
 * Whether the agent of `manifest` takes a message under the settings of a space: a text in `field`,
 * the one it names unless told otherwise, and nothing else that no launch there can give.
 */
export function agentTakesMessage(
  manifest: Pick<AgentManifest, "input">,
  settings: SettingLevels,
  field = readAgentMessageField(manifest),
): boolean {
  if (field === null) return false;
  const input: AgentLaunchInput = {
    ...((manifest.input as SchemaWrapper | undefined) ?? {
      schema: { type: "object", properties: {} },
    }),
    message_field: field,
    locked_fields: settings.space.locked,
    in_force: inputInForce(settings.space, settings.organization),
  };
  // The caller can give what else the agent requires, but nobody what the space locks empty.
  return rawTextField(input) !== undefined && missingRequiredFields(input).locked.length === 0;
}

/**
 * Who may, and with what: never when, so that it does not move while a message is sent, a run ends
 * normally or a question is answered. The run is judged first, for most reads to cost nothing; then,
 * by the rules a launch at the version that ran would refuse it under, its agent and, once it ended,
 * the exchange it would give back.
 */
export async function canMessage(
  c: Context<AppEnv>,
  run: EnrichedRun,
  question: RunQuestion | null,
  permissions: ReadonlySet<string>,
): Promise<boolean> {
  const actor = getActor(c);
  if (!takesMessages(actor, run) || !permissions.has("agents:run")) return false;
  const { message_field: field, packageId: agentId } = run;
  if (run.answered && run.answered_by_run_id === null) return false;
  if (run.status === "input_required" && !run.answered && !question?.can_answer) return false;

  const scope = { orgId: run.orgId, spaceId: run.spaceId };
  const exchange = { id: run.id, conversationId: run.conversation_id };
  try {
    const [block, manifest, settings, whole] = await Promise.all([
      agentExecutionBlock(scope, agentId),
      recordedAgentManifest(run.orgId, agentId, run.version_ref),
      readSettingLevels(scope, agentId),
      // One in progress may not have opened yet, and its launch judged what it continues.
      TERMINAL_RUN_STATUSES.has(run.status)
        ? isContextWhole(scope, exchange, (turn) => continuesRun(permissions, actor, turn))
        : true,
      assertDraftSelectorAllowed(c, agentId, run.version_ref, run.spaceId),
    ]);
    return block === null && whole && !!manifest && agentTakesMessage(manifest, settings, field);
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) return false;
    throw err;
  }
}
