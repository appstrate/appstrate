// SPDX-License-Identifier: Apache-2.0

/** What a chat turn records of a platform tool's result (`TranscriptDriverOptions.toolResponse`). */

import { omitTurnBudgetNote } from "@appstrate/core/chat-turn-metadata";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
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

/** A failed call's text, the model's turn-budget note left out: it is not the reader's. */
function errorText(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object") {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      return omitTurnBudgetNote(content)
        .map((c) =>
          c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "",
        )
        .join("");
    }
    return JSON.stringify(result);
  }
  return result == null ? "" : String(result);
}

/**
 * The recorded response: the model channel without the in-memory `details`, `persistedContent` in
 * place of the content when the tool kept a lighter copy, the connect offers dated here, where they
 * are stored; a failed call's, its text. The presentation and the spaces a call acted in ride
 * beside it, a failure's included: the card names what the call reached either way.
 */
export function chatToolResponse(
  _toolName: string,
  result: unknown,
  isError: boolean,
): ToolResponseRecord {
  if (result == null || typeof result !== "object" || Array.isArray(result)) {
    return { response: isError ? errorText(result) : (result ?? null) };
  }
  const {
    details: _details,
    persistedContent,
    presentation,
    actedSpaceIds,
    ...rest
  } = result as Record<string, unknown> & { presentation?: ToolPresentation };
  const recorded = Array.isArray(persistedContent) ? { ...rest, content: persistedContent } : rest;
  if (!isError && "connectOffers" in recorded) {
    recorded.connectOffers = datedConnectOffers(recorded.connectOffers, new Date());
  }
  return {
    response: isError ? errorText(recorded) : recorded,
    ...(presentation ? { presentation } : {}),
    ...(isStringArray(actedSpaceIds) ? { actedSpaceIds } : {}),
  };
}
