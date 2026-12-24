// SPDX-License-Identifier: Apache-2.0

/** What the chat's cards read off a call of the shared transcript rows. Pure. */

import type { ToolPhase } from "@appstrate/ui/transcript/tool-result";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";

/** A call's phase as the chat's cards read it: interrupted is a failure. */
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
 * target): read from the call, never from the conversation's present limit, which can change
 * afterwards. `undefined` while it runs, and for a call that acts in no space.
 */
export function callSpaceOf(item: Pick<ToolCallItem, "response">): string | undefined {
  const acted = item.response?.acted_space_ids;
  return acted?.[acted.length - 1];
}
