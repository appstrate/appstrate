// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's large tool results: a result too large for the model's context is kept for the turn
 * that produced it and replaced by a link the model reads in chunks with `read_resource`
 * (`linkLargeToolResult`, the runs' own step). The chat has its own share of the process's store:
 * a burst of runs cannot crowd it out, nor the chat the runs.
 *
 * A turn's links live as long as the turn. The next turn rebuilds its session from the stored
 * conversation, which holds the link notice but never the bytes, so `read_resource` answers there
 * that the link is no longer available. Nothing is written at rest.
 */

import type { CallToolResult } from "@appstrate/mcp-transport";
import { largeResults, type LargeResultStore } from "@appstrate/runner-pi/large-result";
import { linkLargeToolResult, type KeptToolResult } from "@appstrate/runner-pi/read-resource-tool";

type KeptText = NonNullable<ReturnType<LargeResultStore["read"]>>;

/** One turn's large results. */
export interface TurnLargeResults {
  /** The turn's id: the owner segment of its links. */
  readonly id: string;
  /** What {@link link} spends, and `read_resource`: the turn's session reports its room to it. */
  readonly tokenBudget: ReturnType<LargeResultStore["open"]>["tokenBudget"];
  /**
   * The budget-and-link step of one tool result: text over the budget is kept and
   * replaced by a link notice. `source` names what produced it, in the store's logs. Refused
   * once the turn released its links, which a late call would otherwise hold past the turn.
   */
  link(result: CallToolResult, source: string): KeptToolResult;
  /**
   * The text behind a link of this turn; `null` for any other URI, a link this turn does not
   * hold included (a previous turn's, another caller's, one evicted).
   */
  resolve(uri: string): KeptText | null;
  /** Drop the turn's links. Idempotent. */
  release(): void;
}

/**
 * Open the large results of a new turn of `caller`. Synchronous: a turn awaits nothing more
 * before its first model request.
 */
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
    id: owner.id,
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
