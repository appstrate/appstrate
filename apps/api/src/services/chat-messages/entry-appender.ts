// SPDX-License-Identifier: Apache-2.0

import type { EventReceipt } from "@appstrate/afps-runtime/interfaces";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";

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
 * before to be stored. One handed as a promise of its body (a compaction waits for the position of
 * the entry its summary keeps history from) keeps its place: what is handed meanwhile goes after it.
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
