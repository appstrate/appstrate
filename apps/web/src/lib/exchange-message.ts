// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { isFileField, type SchemaWrapper } from "@appstrate/core/form";
import {
  partitionInputFields,
  resolvedInputDefaults,
  type AgentInputSettings,
} from "@appstrate/core/input-resolution";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";

/**
 * Whether `run` is read as a message: its agent is made to be talked to. The runs an assistant makes
 * without its owner hold what it was asked, and are read as any other.
 */
export const isTalkedTo = (run: Pick<EnrichedRun, "message_field" | "of_assistant">): boolean =>
  run.message_field !== null && !run.of_assistant;

/**
 * Whether the exchange `run` ends is the reader's own to go on with from its page: one they hold
 * with a saved agent, that no run nor conversation launched. The assistant is written to in the
 * chat, and an agent given external tools by who provides them. The server judges the launch.
 */
export function isOwnExchange(run: EnrichedRun, viewerId: string | undefined): boolean {
  return (
    run.userId !== null &&
    run.userId === viewerId &&
    run.packageId !== null &&
    !run.package_ephemeral &&
    run.runOrigin === "platform" &&
    run.root_run_id === null &&
    run.origin_chat_session_id === null &&
    run.message_session_id === null &&
    run.client_tools === null &&
    !run.can_reply
  );
}

/** Whether a message may follow `run`: it ended, and not on a question. */
export const isAtRest = (run: Pick<EnrichedRun, "status">): boolean =>
  isTerminalRunStatus(run.status) && run.status !== "input_required";

/** Whether a text in `field` alone launches an agent whose input is `input`. */
export function takesMessage(input: SchemaWrapper & AgentInputSettings, field: string): boolean {
  const { schema } = input;
  const property = schema?.properties?.[field];
  if (property?.type !== "string" || isFileField(property)) return false;
  if (partitionInputFields(input, input).locked.includes(field)) return false;
  const values = resolvedInputDefaults(input, input);
  return (schema.required ?? []).every((name) => name === field || values[name] !== undefined);
}
