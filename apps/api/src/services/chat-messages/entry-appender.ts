// SPDX-License-Identifier: Apache-2.0

import type { EventReceipt } from "@appstrate/afps-runtime/interfaces";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";

/** The entry's id, or nothing when the platform cannot tell it. */
export type Receipt = EventReceipt | void;

export interface EntryAppender {
  (
    entry: TranscriptEntryBody | Promise<TranscriptEntryBody>,
    endedRunId?: string,
  ): Promise<Receipt>;
  /** Resolves once every entry handed so far has been stored (or failed). */
  settled(): Promise<unknown>;
}

/**
 * The turn's entries given to `store` in the order they are handed over, none waiting for the one
 * before to be stored: the sink keeps the order, and counts what it was given. An entry may
 * be handed as a promise of its body (a compaction waits for the position of the entry its summary
 * keeps history from): its place is reserved at the call, so an entry handed meanwhile is stored
 * after it, never before. `endedRunId` goes to `store` with the entry.
 */
export function createEntryAppender(
  store: (entry: TranscriptEntryBody, endedRunId?: string) => Promise<Receipt>,
): EntryAppender {
  let given: Promise<unknown> = Promise.resolve();
  let settled: Promise<unknown> = given;
  const append = (
    entry: TranscriptEntryBody | Promise<TranscriptEntryBody>,
    endedRunId?: string,
  ): Promise<Receipt> => {
    const body = given.then(() => entry);
    given = body.catch(() => {});
    const stored = body.then((entry) => store(entry, endedRunId));
    const before = settled;
    settled = stored.catch(() => {}).then(() => before);
    return stored;
  };
  return Object.assign(append, { settled: () => settled });
}
