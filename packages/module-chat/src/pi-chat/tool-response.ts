// SPDX-License-Identifier: Apache-2.0

/** What a chat turn records of a platform tool's result (`TranscriptDriverOptions.toolResponse`). */

import { boundContent, boundText, isTruncationMarker } from "@appstrate/core/bounded-content";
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

/** What a response may weigh: a transcript entry, less what the entry says of the call beside it. */
const RESPONSE_BYTE_LIMIT = TRANSCRIPT_ENTRY_BYTE_LIMIT - 16 * 1024;

/** Room for the note `boundText` ends a cut text with, as JSON. */
const CUT_NOTE_BYTES = 64;

type TextBlock = { type: "text"; text: string };

function isTextBlock(block: unknown): block is TextBlock {
  return (
    !!block &&
    typeof block === "object" &&
    (block as { type?: unknown }).type === "text" &&
    typeof (block as { text?: unknown }).text === "string"
  );
}

/**
 * `response` within {@link RESPONSE_BYTE_LIMIT}, still a response: over the entry's limit, a
 * 512-byte preview would be stored in its place (`boundContent`), and the next turns would replay
 * that. The longest text blocks give up their tail first; a response with too little text to cut
 * is left to the driver.
 */
function withinResponseLimit(response: Record<string, unknown>): Record<string, unknown> {
  const content = response.content;
  if (!Array.isArray(content)) return response;
  const texts = content
    .flatMap((block, index) =>
      isTextBlock(block) ? [{ index, bytes: Buffer.byteLength(block.text, "utf8") }] : [],
    )
    .sort((a, b) => b.bytes - a.bytes);
  let candidate = response;
  let excess = 0;
  // A cut removes at least as many serialised bytes as text bytes: a second pass is rare.
  for (let pass = 0; pass < 3; pass += 1) {
    const bounded = boundContent(candidate, RESPONSE_BYTE_LIMIT);
    if (!isTruncationMarker(bounded) || bounded.reason !== "size") return candidate;
    excess += bounded.bytes - RESPONSE_BYTE_LIMIT;
    const cut = [...content];
    let left = excess;
    for (const { index, bytes } of texts) {
      if (left <= 0) break;
      const keep = Math.max(0, bytes - left - CUT_NOTE_BYTES);
      cut[index] = {
        ...(content[index] as TextBlock),
        text: boundText((content[index] as TextBlock).text, keep),
      };
      left -= bytes - keep;
    }
    if (left > 0) return response;
    candidate = { ...response, content: cut };
  }
  return candidate;
}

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
    response: withinResponseLimit(recorded),
    ...(presentation ? { presentation } : {}),
    ...(isStringArray(actedSpaceIds) ? { actedSpaceIds } : {}),
    ...(endedRunId ? { endedRunId } : {}),
  };
}
