// SPDX-License-Identifier: Apache-2.0

/** Whether the caller of a run's read may go on with its exchange by a message alone. */

import type { Context } from "hono";
import type { SchemaWrapper } from "@appstrate/core/form";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import type { EnrichedRun, RunQuestion } from "@appstrate/shared-types";
import type { AppEnv } from "../types/index.ts";
import { actorOwns, getActor } from "../lib/actor.ts";
import { ApiError } from "../lib/errors.ts";
import { agentExecutionBlock, assertDraftSelectorAllowed } from "../lib/package-access.ts";
import { continuesRun } from "../lib/run-visibility.ts";
import { recordedAgentManifest } from "./agent-version-resolver.ts";
import { otherRequiredFields, textField, type AgentInput } from "./chat-messages/agent-input.ts";
import { inputInForce, readSettingLevels } from "./package-settings.ts";
import { isContextWhole } from "./run-continuation.ts";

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
  const { message_field: field, packageId: agentId } = run;
  const actor = getActor(c);
  if (
    field === null ||
    agentId === null ||
    run.package_ephemeral ||
    run.runOrigin === "remote" ||
    run.client_tools !== null ||
    run.of_assistant ||
    run.root_run_id !== null ||
    run.origin_chat_session_id !== null ||
    run.message_session_id !== null ||
    !permissions.has("agents:run") ||
    !actorOwns(actor, run)
  ) {
    return false;
  }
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
    if (block !== null || !manifest || !whole) return false;
    const input: AgentInput = {
      ...((manifest.input as SchemaWrapper | undefined) ?? {
        schema: { type: "object", properties: {} },
      }),
      message_field: field,
      locked_fields: settings.space.locked,
      in_force: inputInForce(settings.space, settings.organization),
    };
    return takesRawText(input, field) && otherRequiredFields(input, field).length === 0;
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) return false;
    throw err;
  }
}

/**
 * The chat reads the JSON a text holds for an object or a list; a message box sends the text as it
 * is, which the launch makes neither of these nor `null`.
 */
function takesRawText(input: AgentInput, field: string): boolean {
  if (textField(input) === undefined) return false;
  const types = [input.schema.properties[field]?.type].flat();
  return !types.every((type) => type === "object" || type === "array" || type === "null");
}
