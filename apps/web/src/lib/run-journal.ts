// SPDX-License-Identifier: Apache-2.0

/** What the run Journal's tools hand out: the transcript as a JSON file, an entry's link. Pure. */

import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { TRANSCRIPT_FILTERS, type TranscriptFilter } from "@appstrate/ui/transcript/rows";

/** The search parameter naming the Journal's entry: a link or a reload scrolls to it and opens it. */
export const ENTRY_PARAM = "entry";

/** The search parameter a run's overview opens the Journal on (`?journalFilter=errors`). */
export const JOURNAL_FILTER_PARAM = "journalFilter";

export function parseJournalFilter(value: string | null): TranscriptFilter | undefined {
  return (TRANSCRIPT_FILTERS as readonly string[]).includes(value ?? "")
    ? (value as TranscriptFilter)
    : undefined;
}

/** The transcript export: its entries as the API returns them, and the file it downloads as. */
export function transcriptExport(
  runId: string,
  entries: readonly PublicTranscriptEntry[],
): { filename: string; json: string } {
  return {
    filename: `run-${runId}-transcript.json`,
    json: `${JSON.stringify({ run_id: runId, entries }, null, 2)}\n`,
  };
}

/** The address of entry `entryId` on the run page `href` (its Journal tab, the entry named). */
export function entryLink(href: string, entryId: string): string {
  const url = new URL(href);
  url.searchParams.set(ENTRY_PARAM, entryId);
  url.searchParams.delete(JOURNAL_FILTER_PARAM);
  url.hash = "journal";
  return url.toString();
}
