// SPDX-License-Identifier: Apache-2.0

/**
 * One key order for the arguments of every tool call a model request carries.
 *
 * Providers cache a prompt by its exact prefix. The running turn holds a call's arguments in the
 * order the model wrote them; the next turn reads them off `transcript_entries`, whose `jsonb`
 * keeps an order of its own. Sent as they come, they would differ at the previous turn's first
 * call, and all that follows it would be written to the cache again.
 */

import type { ExtensionFactory } from "@appstrate/runner-pi";

function inKeyOrder<T>(value: T): T {
  if (Array.isArray(value)) return value.map(inKeyOrder) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, child]) => [key, inKeyOrder(child)]),
  ) as T;
}

export const toolCallKeyOrderExtension: ExtensionFactory = (pi) => {
  pi.on("context", ({ messages }) => {
    // Edited in place: Pi hands a copy, and a new list would make it rebuild its system message.
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const block of message.content) {
        if (block.type === "toolCall") block.arguments = inKeyOrder(block.arguments);
      }
    }
  });
};
