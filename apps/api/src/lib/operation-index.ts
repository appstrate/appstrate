// SPDX-License-Identifier: Apache-2.0

/**
 * Markdown heading the MCP server emits before the cached operation index in
 * its server instructions, and the cut point of {@link applyOperationIndexPolicy}. Shared so the
 * emitter (`apps/api` MCP router) and the cut use the same literal — a drift would silently leave
 * the index in place, costing cache.
 */
export const OPERATION_INDEX_HEADING = "## Operation index";

/**
 * The MCP server's `instructions` as a loop's system prompt takes them. The trailing operation index
 * is dropped for the providers without a prompt cache, where the multi-KB index would be re-sent
 * uncached on every step: Mistral, and codex (the chatgpt.com backend is not prompt-cached the way
 * Anthropic/OpenAI are). The tools are unaffected: search finds an operation all the same.
 */
export function applyOperationIndexPolicy(instructions: string, apiShape: string): string {
  const drop = apiShape === "mistral-conversations" || apiShape === "openai-codex-responses";
  const index = drop ? instructions.indexOf(OPERATION_INDEX_HEADING) : -1;
  return index < 0 ? instructions : instructions.slice(0, index).trimEnd();
}
