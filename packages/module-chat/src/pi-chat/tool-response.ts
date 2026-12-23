// SPDX-License-Identifier: Apache-2.0

/** What a chat turn records of a platform tool's result (`TranscriptDriverOptions.toolResponse`). */

import { boundToolResult } from "@appstrate/core/bounded-content";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import { TRANSCRIPT_ENTRY_BYTE_LIMIT } from "@appstrate/core/transcript";
import type { ToolResponseRecord } from "@appstrate/runner-pi";
import { datedConnectOffers } from "../connect-offer.ts";

/**
 * Strip an `mcp__<server>__` prefix so tool names match the bare MCP names
 * (`mcp__platform__search` → `search`). Tool names may themselves contain `__`, so the split
 * drops exactly the `mcp` + server segments. Non-MCP names pass through.
 */
export function stripMcpToolPrefix(name: string): string {
  const parts = name.split("__");
  if (parts.length >= 3 && parts[0] === "mcp") return parts.slice(2).join("__");
  return name;
}

/** The space a platform tool call names (`space_id`), where it is dispatched; none when it names none. */
export function dispatchSpace(args: Record<string, unknown>): string | undefined {
  return typeof args.space_id === "string" ? args.space_id : undefined;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/**
 * What a response may weigh: a transcript entry, less what the entry says of the call beside it.
 * Over the entry's limit, the store would keep a 512-byte preview in the response's place, and the
 * next turns would replay that.
 */
const RESPONSE_BYTE_LIMIT = TRANSCRIPT_ENTRY_BYTE_LIMIT - 16 * 1024;

/**
 * The recorded response: the model channel without the in-memory `details`, `persistedContent` in
 * place of the content when it holds bytes the transcript never does, the connect offers dated
 * here, where they are stored, its text cut to {@link RESPONSE_BYTE_LIMIT}; of a failed call, its
 * content alone. The presentation and the spaces a call acted in ride beside it, a failure's
 * included: the card names what the call reached either way. So does the run it returned ended,
 * for the turn alone.
 */
export function chatToolResponse(
  _toolName: string,
  result: unknown,
  isError: boolean,
): ToolResponseRecord & { endedRunId?: string } {
  if (result == null || typeof result !== "object" || Array.isArray(result)) {
    return { response: result ?? null };
  }
  const {
    details: _details,
    persistedContent,
    presentation,
    actedSpaceIds,
    endedRunId,
    ...rest
  } = result as Record<string, unknown> & { presentation?: ToolPresentation; endedRunId?: string };
  const content = Array.isArray(persistedContent) ? persistedContent : rest.content;
  const recorded: Record<string, unknown> = isError
    ? { content, ...(rest.relayed === true && { relayed: true }) }
    : { ...rest, content };
  if ("connectOffers" in recorded) {
    recorded.connectOffers = datedConnectOffers(recorded.connectOffers, new Date());
  }
  return {
    response: boundToolResult(recorded, RESPONSE_BYTE_LIMIT),
    ...(presentation ? { presentation } : {}),
    ...(isStringArray(actedSpaceIds) ? { actedSpaceIds } : {}),
    ...(endedRunId ? { endedRunId } : {}),
  };
}
