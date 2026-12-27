// SPDX-License-Identifier: Apache-2.0

/** Whether the caller of a run's read may go on with its exchange by a message alone. */

import type { Context } from "hono";
import type { SchemaWrapper } from "@appstrate/core/form";
import {
  resolvedInputDefaults,
  takesWords,
  type AgentInputSettings,
} from "@appstrate/core/input-resolution";
import type { EnrichedRun, RunQuestion } from "@appstrate/shared-types";
import type { AppEnv } from "../types/index.ts";
import { actorOwns, getActor } from "../lib/actor.ts";
import { ApiError } from "../lib/errors.ts";
import { agentExecutionBlock, assertDraftSelectorAllowed } from "../lib/package-access.ts";
import { resolveAgentRunManifest } from "./agent-version-resolver.ts";
import { getPackage } from "./package-catalog.ts";
import { getPackageSettingsInForce } from "./package-settings.ts";

/**
 * Who may, and with what: never when, so that it does not move while a message is sent, a run ends or
 * a question is answered. The run is judged first, for most reads to cost nothing; then its agent, by
 * the rules a launch at the version that ran would refuse it under.
 */
export async function canMessage(
  c: Context<AppEnv>,
  run: EnrichedRun,
  question: RunQuestion | null,
  permissions: ReadonlySet<string>,
): Promise<boolean> {
  const { message_field: field, packageId: agentId } = run;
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
    !actorOwns(getActor(c), run)
  ) {
    return false;
  }
  if (run.answered && run.answered_by_run_id === null) return false;
  if (run.status === "input_required" && !run.answered && !question?.can_answer) return false;

  const scope = { orgId: run.orgId, spaceId: run.spaceId };
  const [block, agent, settings] = await Promise.all([
    agentExecutionBlock(scope, agentId),
    getPackage(agentId, run.orgId),
    getPackageSettingsInForce(scope, agentId),
  ]);
  if (block !== null || !agent) return false;
  try {
    await assertDraftSelectorAllowed(c, agentId, run.version_ref, run.spaceId);
    const { manifest } = (await resolveAgentRunManifest(agent, run.version_ref)).agent;
    const input = { values: settings.values, locked_fields: settings.locked };
    return takesTextAlone(manifest.input as SchemaWrapper | undefined, input, field);
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) return false;
    throw err;
  }
}

/** Whether a launch needs no more than a text in `field`: every other required field has its value. */
function takesTextAlone(
  input: SchemaWrapper | undefined,
  settings: AgentInputSettings,
  field: string,
): boolean {
  const schema = input?.schema;
  if (schema?.properties?.[field]?.type !== "string") return false;
  if (!takesWords(input!, settings, field)) return false;
  const values = resolvedInputDefaults(input, settings);
  return (schema.required ?? []).every((name) => name === field || values[name] !== undefined);
}
