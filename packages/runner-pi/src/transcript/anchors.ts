// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The transcript entry each message of a Pi session comes from. A summary names the first message
 * it keeps by an id of Pi's session, which is gone once the loop ends: the entry's id stays.
 */

import type { ExtensionFactory } from "../pi-sdk.ts";
import { contentText, createAbortRace, settledWithin } from "./timing.ts";

/** How long a summary waits for the ids of the entries before it: past it, it names an earlier one. */
const RECEIPT_WAIT_MS = 10_000;

/** The session surface read: Pi's entries, from its first to the one the loop stands on. */
interface SessionBranch {
  getBranch(): ReadonlyArray<{ id: string; message?: { role: string; content?: unknown } }>;
}

export interface EntryAnchors {
  /**
   * `entryId` holds `message`: Pi's own object for one it settled, the text of one it was given.
   * A promise while the store has yet to answer; no id, or a rejection: it holds none.
   */
  stored(message: object | string, entryId: string | Promise<string | undefined>): void;
  /**
   * The entry the history kept from `piEntryId` on starts at; one before it when its own is not
   * known, so that nothing kept is lost. `undefined`: none is.
   */
  keptFrom(piEntryId: unknown): string | undefined;
  /** Ends each summary once the ids still awaited are in, so that `keptFrom` knows them. */
  extension: ExtensionFactory;
}

/**
 * `origins`: the entries behind the messages the session was opened on (`reconstructPiSession`).
 * `stop` ends a summary's wait.
 */
export function createEntryAnchors(
  session: SessionBranch,
  origins: ReadonlyMap<string, string>,
  stop?: AbortSignal,
): EntryAnchors {
  const settled = new WeakMap<object, string>();
  const given = new Map<string, string>();
  const awaited = new Set<Promise<void>>();
  const stopped = createAbortRace(stop, () => new Error("The loop was stopped"));

  const hold = (message: object | string, entryId: string): void => {
    if (typeof message === "object") settled.set(message, entryId);
    // The same text given twice: the first, for the same reason `keptFrom` goes back.
    else if (!given.has(message)) given.set(message, entryId);
  };

  return {
    stored(message, entryId) {
      if (typeof entryId === "string") return hold(message, entryId);
      const answered: Promise<void> = entryId
        .then((id) => (id === undefined ? undefined : hold(message, id)))
        .catch(() => {})
        .finally(() => awaited.delete(answered));
      awaited.add(answered);
    },
    extension: (pi) => {
      // Pi waits for this handler between a summary and its `compaction_end`.
      pi.on("session_compact", async () => {
        await settledWithin(stopped.race(Promise.all(awaited)), RECEIPT_WAIT_MS);
      });
    },
    keptFrom(piEntryId) {
      const branch = session.getBranch();
      const cut = branch.findIndex(({ id }) => id === piEntryId);
      if (cut < 0) return undefined;
      // Pi may cut at an entry of its own (a model change) that stands before the message.
      const first = branch.findIndex(({ message }, at) => at >= cut && message !== undefined);
      for (const { id, message } of branch.slice(0, first + 1).reverse()) {
        // An answer without its call is refused by a provider: never the first.
        if (!message || message.role === "toolResult") continue;
        const entryId =
          origins.get(id) ??
          settled.get(message) ??
          (message.role === "user" ? given.get(contentText(message.content)) : undefined);
        if (entryId !== undefined) return entryId;
      }
      return undefined;
    },
  };
}
