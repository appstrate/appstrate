// SPDX-License-Identifier: Apache-2.0

/** What the chat's cards read off a call of the shared transcript rows. Pure. */

import { responseOutcome } from "@appstrate/ui/transcript/tool-presentation";
import type { ToolPhase } from "@appstrate/ui/transcript/tool-result";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { outcomeSpaceOf } from "./conversation-scope.ts";

/** A call's phase as the chat's cards read it: interrupted is a failure. */
export function callPhase(item: ToolCallItem): ToolPhase {
  switch (item.state) {
    case "running":
      return "running";
    case "success":
      return "success";
    default:
      return "error";
  }
}

/** The space the call acted in, stamped on its response. */
export function callSpaceOf(item: ToolCallItem): string | undefined {
  return outcomeSpaceOf(responseOutcome(item.response));
}
