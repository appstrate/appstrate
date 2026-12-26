// SPDX-License-Identifier: Apache-2.0

/**
 * What a conversation adds to a result of the platform's own tools: the spaces it names or read are
 * recorded before the model reads it, its connect links become cards, a text too large is kept for
 * the message, and the run it tells ended is named.
 */

import { asRecordOrNull } from "@appstrate/core/safe-json";
import { offerScopeOf, type OfferScope } from "@appstrate/core/connect-offer";
import { TOOL_PRESENTATION_META_KEY } from "@appstrate/core/mcp-presentation";
import { disclosedSpaces, OPERATION_SPACES_META_KEY } from "@appstrate/core/mcp-spaces";
import { isStartRunTerminalStatus } from "@appstrate/core/start-run-client";
import { isRelayedResult, type CallToolResult, type Tool } from "@appstrate/mcp-transport";
import type { ToolSourceFinishContext } from "@appstrate/runner-pi";
import type { FileDelivery } from "@appstrate/runner-pi/file-input";
import type { TurnPdfInput } from "@appstrate/runner-pi/pdf-input";
import {
  finishPlatformResult,
  mcpResultToPi,
  withTurnBudgetNote,
  type PlatformResultOptions,
} from "@appstrate/runner-pi/platform-result";
import { linkLargeToolResult } from "@appstrate/runner-pi/read-resource-tool";
import { LINKED_SUMMARY_FIELD, linkedResultSummary } from "@appstrate/ui/transcript/tool-result";
import type { MessageLargeResults } from "./read-resource.ts";
import type { PiToolResult, PiTurnBudget } from "./tool-result.ts";
import { recordResultSpaces, type TurnSpaces } from "./turn-spaces.ts";

/** What the chat's screen reads of the outcome of a text kept behind a link. */
const CHAT_SCREEN = {
  linkedSummary: (payload: unknown) => {
    const summary = linkedResultSummary(payload);
    return summary && { [LINKED_SUMMARY_FIELD]: summary };
  },
};

type MessageResultOptions = PlatformResultOptions & { budget: PiTurnBudget };

/** How a result of the platform reaches a message's model and screen. */
export const messageResultOptions = (message: {
  largeResults: Pick<MessageLargeResults, "budget">;
  fileDelivery: FileDelivery;
  pdfInput?: TurnPdfInput;
  turnBudget: PiTurnBudget;
}): MessageResultOptions => ({
  link: (result, source) => linkLargeToolResult(result, message.largeResults.budget, source),
  images: message.fileDelivery.image,
  ...(message.pdfInput ? { pdfInput: message.pdfInput } : {}),
  budget: message.turnBudget,
  screen: CHAT_SCREEN,
});

/** A result as the platform's server sent it, and the tool that gave it. */
export interface SentResult {
  tool: Tool;
  result: CallToolResult;
}

/**
 * Finish the result of a tool of the platform's server, called under the server's name. The spaces
 * are read from what the server `sent`: `visible` is projected for the model
 * (`assistantVisibleMcpResult`), which drops a structured payload beside an audience-private block.
 */
export async function finishServerResult(
  visible: CallToolResult,
  call: ToolSourceFinishContext,
  { tool, result: sent }: SentResult,
  organization: TurnSpaces,
  options: MessageResultOptions,
): Promise<PiToolResult> {
  const { args } = call;
  const scope = offerScopeOf(tool.name, { arguments: args, relayed: isRelayedResult(sent) });
  // The space an operation acted in is recorded before its dispatch (`beforeMcpSpaceAct`); any
  // other (a search's, the alternatives of a refusal) only its result tells.
  const acted = sent._meta?.[OPERATION_SPACES_META_KEY];
  const actedSpaceIds =
    Array.isArray(acted) &&
    acted.every(
      (id): id is string =>
        typeof id === "string" && organization.spaces.some((space) => space.id === id),
    )
      ? acted
      : undefined;
  const refusal =
    acted !== undefined && !actedSpaceIds
      ? {
          code: "spaces_not_recorded",
          error: "The operation returned a space outside this conversation.",
        }
      : await recordResultSpaces(organization, disclosedSpaces(tool, args, sent));
  if (refusal) return refused(refusal, sent, scope, options.budget);
  const finished = await finishPlatformResult(visible, call, options);
  const endedRunId = tool.name === "invoke_operation" ? endedRunOf(sent) : undefined;
  return {
    ...finished,
    ...(actedSpaceIds && { actedSpaceIds }),
    ...(endedRunId && { endedRunId }),
  };
}

/**
 * A refusal rendered as the platform renders its own (`refusalResult`): failed, presented as the
 * call `sent` answered was.
 */
function refused(
  refusal: Record<string, unknown>,
  sent: CallToolResult,
  scope: OfferScope,
  budget: PiTurnBudget,
): PiToolResult {
  return withTurnBudgetNote(
    mcpResultToPi(
      {
        content: [{ type: "text", text: JSON.stringify(refusal, null, 2) }],
        isError: true,
        _meta: { [TOOL_PRESENTATION_META_KEY]: sent._meta?.[TOOL_PRESENTATION_META_KEY] },
      },
      scope,
    ),
    budget,
  );
}

/**
 * The head of a run as the API serves it, up to its status: no nested value comes before it. Read
 * where the MCP server cut the body, which is then no JSON.
 */
const RUN_HEAD = /^\{"id":"(?<id>[^"]+)"[^{}]*?"status":"(?<status>[^"]+)"/;

/** The run an operation answered itself, ended (`getRun` read it, `cancelRun` did it). */
function endedRunOf(sent: CallToolResult): string | undefined {
  const body = asRecordOrNull(sent.structuredContent)?.body;
  const run = typeof body === "string" ? RUN_HEAD.exec(body)?.groups : asRecordOrNull(body);
  return typeof run?.id === "string" && isStartRunTerminalStatus(run.status) ? run.id : undefined;
}
