// SPDX-License-Identifier: Apache-2.0

import type { TranscriptEntryBody } from "@appstrate/core/transcript";

export interface EntryAppender {
  (entry: TranscriptEntryBody | Promise<TranscriptEntryBody>): Promise<number>;
  /** Resolves once every entry handed so far has been stored (or failed). */
  settled(): Promise<unknown>;
}

/**
 * The turn's entries stored one after the other, in the order they are handed over. An entry may
 * be handed as a promise of its body (a compaction waits for the position of the entry its summary
 * keeps history from): its place is reserved at the call, so an entry handed meanwhile is stored
 * after it, never before.
 */
export function createEntryAppender(
  store: (entry: TranscriptEntryBody) => Promise<number>,
): EntryAppender {
  let chain: Promise<unknown> = Promise.resolve();
  const append = (entry: TranscriptEntryBody | Promise<TranscriptEntryBody>): Promise<number> => {
    const stored = chain.then(async () => store(await entry));
    chain = stored.catch(() => {});
    return stored;
  };
  return Object.assign(append, { settled: (): Promise<unknown> => chain });
}
