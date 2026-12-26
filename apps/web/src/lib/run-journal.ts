// SPDX-License-Identifier: Apache-2.0

/** What the run Journal's tools hand out: the transcript as a JSON file, an entry's link. Pure. */

import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { TRANSCRIPT_FILTERS, type TranscriptFilter } from "@appstrate/ui/transcript/rows";
import type { TranscriptStatus } from "@appstrate/ui/transcript/use-transcript";
import { RUN_THREAD_HASH } from "./addresses";

/** The search parameter naming the Journal's entry: a link or a reload scrolls to it and opens it. */
export const ENTRY_PARAM = "entry";

/** Qualifies {@link ENTRY_PARAM}: which of the entry's actions, by its tool call id. */
export const ACTION_PARAM = "action";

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
    json: `${JSON.stringify({ runId, entries }, null, 2)}\n`,
  };
}

/**
 * Copy and export hand out the transcript: only once it is read whole, never a part of it (pages
 * still on their way, a failed read, a retry under way).
 */
export function transcriptIsWhole(status: TranscriptStatus): boolean {
  return status === "ready";
}

/** The Journal of the run page at `path`, open on entry `entryId`, or on its action `toolCallId`. */
export function entryLink(path: string, entryId: string, toolCallId?: string): string {
  const params = new URLSearchParams({
    [ENTRY_PARAM]: entryId,
    ...(toolCallId !== undefined && { [ACTION_PARAM]: toolCallId }),
  });
  return `${path}?${params}${RUN_THREAD_HASH}`;
}

/**
 * The entry the Journal's list scrolls to: the one `?entry=` names when a navigation brought it
 * (a load, Back, Forward: `POP`), or anything but the list's own opening of a line's detail, which
 * must leave the list where the reader has it.
 */
export function journalAnchor({
  entry,
  navigation,
  openedFromList,
}: {
  entry: string | null;
  /** How the address was reached (React Router's navigation type). */
  navigation: string;
  openedFromList: string | null;
}): string | null {
  if (entry === null) return null;
  return navigation === "POP" || entry !== openedFromList ? entry : null;
}
