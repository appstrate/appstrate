// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's large tool results: a result too large for the model's context is kept for the turn
 * that produced it and replaced by a link the model reads in chunks with `read_resource`
 * (`linkLargeToolResult`, the runs' own step). The store is the chat's own instance, never the
 * runs': a burst of runs cannot crowd the chat out of it, nor the chat the runs.
 *
 * A turn's links live as long as the turn. The next turn rebuilds its session from the stored
 * conversation, which holds the link notice but never the bytes, so a link read there answers
 * {@link expiredLinkMessage}. Nothing is written at rest.
 */

import type { CallToolResult } from "@appstrate/mcp-transport";
import { createLargeResultStore, parseBlobUri } from "@appstrate/runner-pi/large-result";
import { linkLargeToolResult } from "@appstrate/runner-pi/read-resource-tool";
import { piChatMaxConcurrency } from "./concurrency.ts";

type LargeResultStore = ReturnType<typeof createLargeResultStore>;
type TurnBudget = Parameters<LargeResultStore["open"]>[1];
type KeptText = NonNullable<ReturnType<LargeResultStore["read"]>>;

/**
 * Bytes one turn keeps: eight results at the 2 MiB a chat caller's tool result is bounded to on
 * the platform side. Past it the turn evicts its own oldest links (read later, they answer the
 * expiry message), and a single result over it is cut with a note.
 */
const CHAT_LARGE_RESULT_MAX_BYTES_PER_TURN = 16 * 1024 * 1024;

/**
 * Bytes every turn together keeps, whatever `CHAT_PI_MAX_CONCURRENCY` is raised to: half the
 * pool the runs of this process share. Past it a result is cut with a note, the turn goes on.
 */
const CHAT_LARGE_RESULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

let store: LargeResultStore | undefined;

/**
 * The chat's store, created on first use: one turn's bound times the turns the chat admits at
 * once (6 by default: 96 MiB), never more than {@link CHAT_LARGE_RESULT_MAX_TOTAL_BYTES}.
 */
export function chatLargeResultStore(): LargeResultStore {
  store ??= createLargeResultStore({
    maxBytesPerOwner: CHAT_LARGE_RESULT_MAX_BYTES_PER_TURN,
    maxTotalBytes: Math.min(
      piChatMaxConcurrency() * CHAT_LARGE_RESULT_MAX_BYTES_PER_TURN,
      CHAT_LARGE_RESULT_MAX_TOTAL_BYTES,
    ),
  });
  return store;
}

/** What `read_resource` answers for a link this turn does not hold. */
export function expiredLinkMessage(uri: string): string {
  return (
    `${uri} is no longer available: a large tool result is kept only during the turn that ` +
    `produced it. Call the tool that produced it again for a new link.`
  );
}

/** A tool result through the budget-and-link step. */
export interface LinkedToolResult {
  /** The result as the model reads it: text kept for the turn is replaced by a link notice. */
  result: CallToolResult;
  /** The links this step made, each named by its notice in `result`; empty when it kept nothing. */
  links: readonly string[];
}

/** One turn's large results. */
export interface TurnLargeResults {
  /** The turn's id: the owner segment of its links. */
  readonly id: string;
  /**
   * The budget-and-link step of one tool result: text over the turn's budget is kept and
   * replaced by a link notice. `source` names what produced it, in the store's logs. Refused
   * once the turn released its links, which a late call would otherwise hold past the turn.
   */
  link(result: CallToolResult, source: string): LinkedToolResult;
  /**
   * The text behind a link of this turn; `null` for a URI that is no link. A link this turn
   * does not hold (a previous turn's, another caller's, one evicted) throws
   * {@link expiredLinkMessage}: it is never handed to another reader.
   */
  resolve(uri: string): KeptText | null;
  /** Drop the turn's links. Idempotent. */
  release(): void;
}

/**
 * Open the large results of a new turn of `caller`. Synchronous: a turn awaits nothing more
 * before its first model request. `budget` sizes the turn's token budget on the model's window.
 */
export function openTurnLargeResults(
  caller: { orgId: string; userId: string },
  options: { budget?: TurnBudget; store?: LargeResultStore } = {},
): TurnLargeResults {
  const kept = options.store ?? chatLargeResultStore();
  const owner = {
    kind: "chat" as const,
    orgId: caller.orgId,
    userId: caller.userId,
    id: crypto.randomUUID(),
  };
  const deps = kept.open(owner, options.budget);
  let released = false;
  return {
    id: owner.id,
    link(result, source) {
      if (released) throw new Error("This chat turn has ended: its tool results are not kept.");
      const held = new Set(deps.blobStore.list().map((blob) => blob.uri));
      const linked = linkLargeToolResult(result, deps, source);
      return {
        result: linked,
        links: deps.blobStore.list().flatMap((blob) => (held.has(blob.uri) ? [] : [blob.uri])),
      };
    },
    resolve(uri) {
      if (!parseBlobUri(uri)) return null;
      const text = kept.read(owner, uri);
      if (!text) throw new Error(expiredLinkMessage(uri));
      return text;
    },
    release() {
      if (released) return;
      released = true;
      kept.dispose(owner);
    },
  };
}
