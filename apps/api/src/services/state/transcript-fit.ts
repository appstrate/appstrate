// SPDX-License-Identifier: Apache-2.0

/**
 * How the transcript store bounds an entry before it writes it (`appendTranscriptEntries`). Pure
 * and free of the database client, so data script `0074` reports exactly what the store keeps.
 */

import {
  boundTranscriptEntry,
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  TRANSCRIPT_PART_BYTE_LIMIT,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";

/** Smallest part budget the store backstop bounds an entry to. */
const MIN_PART_BYTES = 256;

function entryBytes(entry: TranscriptEntryBody): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

interface FittedTranscriptEntry {
  entry: TranscriptEntryBody;
  /** The entry's size before it was bounded. */
  bytes: number;
  storedBytes: number;
  /** The part budget the stored entry was bounded at. */
  partBudgetBytes: number;
}

/**
 * `entry` with every part within {@link TRANSCRIPT_PART_BYTE_LIMIT} (an entry ingested over HTTP
 * from a remote runner arrives unbounded), a `user` entry's text parts within four times it, then
 * within {@link TRANSCRIPT_ENTRY_BYTE_LIMIT}: bounded again, at halving part budgets, until it fits.
 * Never dropped: an entry no budget fits (thousands of parts) is stored at the smallest.
 */
export function fitTranscriptEntry(entry: TranscriptEntryBody): FittedTranscriptEntry {
  let budget = TRANSCRIPT_PART_BYTE_LIMIT;
  let bounded = boundTranscriptEntry(entry, budget);
  for (; entryBytes(bounded) > TRANSCRIPT_ENTRY_BYTE_LIMIT && budget > MIN_PART_BYTES;) {
    budget /= 2;
    bounded = boundTranscriptEntry(entry, budget);
  }
  return {
    entry: bounded,
    bytes: entryBytes(entry),
    storedBytes: entryBytes(bounded),
    partBudgetBytes: budget,
  };
}
