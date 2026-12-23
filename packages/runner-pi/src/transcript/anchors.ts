// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The transcript entry each message of a Pi session comes from. A summary names the first message
 * it keeps by an id of Pi's session, which is gone once the loop ends: the entry's id stays.
 */

import { contentText } from "./timing.ts";

/** The session surface read: Pi's entries, from its first to the one the loop stands on. */
interface SessionBranch {
  getBranch(): ReadonlyArray<{ id: string; message?: { role: string; content?: unknown } }>;
}

export interface EntryAnchors {
  /** `entryId` holds `message`: Pi's own object for one it settled, the text of one it was given. */
  stored(message: object | string, entryId: string): void;
  /**
   * The entry the history kept from `piEntryId` on starts at; one before it when its own is not
   * known (yet), so that nothing kept is lost. `undefined`: none is.
   */
  keptFrom(piEntryId: unknown): string | undefined;
}

/** `origins`: the entries behind the messages the session was opened on (`reconstructPiSession`). */
export function createEntryAnchors(
  session: SessionBranch,
  origins: ReadonlyMap<string, string>,
): EntryAnchors {
  const settled = new WeakMap<object, string>();
  const given = new Map<string, string>();

  return {
    stored(message, entryId) {
      if (typeof message === "object") settled.set(message, entryId);
      // The same text given twice: the first, for the same reason `keptFrom` goes back.
      else if (!given.has(message)) given.set(message, entryId);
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
