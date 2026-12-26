// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's large tool results: kept in the chat's share of the process's store for the turn that
 * produced them, and read in chunks through a link (`linkLargeToolResult`, the runs' own step). The
 * next turn finds the link's notice in the stored conversation, never its bytes: `read_resource`
 * answers there that the link is no longer available.
 */

import type { CallToolResult } from "@appstrate/mcp-transport";
import { largeResults, type LargeResultStore } from "@appstrate/runner-pi/large-result";
import { linkLargeToolResult, type KeptToolResult } from "@appstrate/runner-pi/read-resource-tool";

type KeptText = NonNullable<ReturnType<LargeResultStore["read"]>>;

export interface TurnLargeResults {
  /** What {@link link} spends, and `read_resource`: the turn's session reports its room to it. */
  readonly tokenBudget: ReturnType<LargeResultStore["open"]>["tokenBudget"];
  /**
   * The budget-and-link step of one tool result; `source` names what produced it, in the store's
   * logs. Refused once the turn released its links, which a late call would hold past the turn.
   */
  link(result: CallToolResult, source: string): KeptToolResult;
  /** The text behind a link of this turn; `null` for any other, an evicted one included. */
  resolve(uri: string): KeptText | null;
  /** Drop the turn's links. Idempotent. */
  release(): void;
}

/** Synchronous: a turn awaits nothing more before its first model request. */
export function openTurnLargeResults(
  caller: { orgId: string; userId: string },
  options: { store?: LargeResultStore } = {},
): TurnLargeResults {
  const kept = options.store ?? largeResults;
  const owner = {
    kind: "chat" as const,
    orgId: caller.orgId,
    userId: caller.userId,
    id: crypto.randomUUID(),
  };
  const deps = kept.open(owner);
  let released = false;
  return {
    tokenBudget: deps.tokenBudget,
    link(result, source) {
      if (released) throw new Error("This chat turn has ended: its tool results are not kept.");
      return linkLargeToolResult(result, deps, source);
    },
    resolve: (uri) => kept.read(owner, uri),
    release() {
      if (released) return;
      released = true;
      kept.dispose(owner);
    },
  };
}
