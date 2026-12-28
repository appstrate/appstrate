// SPDX-License-Identifier: Apache-2.0

/** What the cards of a transcript read off a call. Pure. */

import type { ToolPhase } from "./tool-result.ts";
import type { ToolCallItem } from "./transcript-rows.ts";

/** A call's phase as a card reads it: interrupted is a failure. */
export function callPhase(item: ToolCallItem): ToolPhase {
  switch (item.state) {
    case "running":
      return "running";
    case "success":
    case "handed_over":
      return "success";
    default:
      return "error";
  }
}

/**
 * The space the call acted in, as its response says it (`acted_space_ids`, the last being the
 * target): read from the call, never from what holds it, whose space can change afterwards.
 * `undefined` while it runs, and for a call that acts in no space.
 */
export function callSpaceOf(item: Pick<ToolCallItem, "response">): string | undefined {
  const acted = item.response?.acted_space_ids;
  return acted?.[acted.length - 1];
}
