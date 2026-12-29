// SPDX-License-Identifier: Apache-2.0

/** A run's Trace: the address of one of its lines, the filter it opens on, the file it exports. Pure. */

import { asRecord } from "@appstrate/core/safe-json";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import {
  isUnwritten,
  messageText,
  preparingText,
  stepText,
  toolCallText,
  TRANSCRIPT_FILTERS,
  type TranscriptFilter,
  type TranscriptItem,
} from "@appstrate/ui/transcript/rows";
import type { TranscriptTranslate } from "@appstrate/ui/transcript/transcript-text";
import { RUN_TRACE_HASH } from "./addresses";

/** The search parameter naming the line the Trace opens on, as {@link lineAt} reads it. */
export const ENTRY_PARAM = "entry";

/** The search parameter a run's overview opens the Trace on (`?traceFilter=errors`). */
export const TRACE_FILTER_PARAM = "traceFilter";

/** What a run's Trace opens on: a filter, or a line, as {@link lineAt} reads it. */
export interface TraceOpening {
  filter?: TranscriptFilter | undefined;
  line?: string;
}

/** What an address opens the Trace on. A line it names is never hidden by a filter it also carries. */
export function traceOpening(search: string): TraceOpening {
  const params = new URLSearchParams(search);
  const line = params.get(ENTRY_PARAM);
  if (line !== null) return { line };
  const filter = params.get(TRACE_FILTER_PARAM);
  return {
    filter: (TRANSCRIPT_FILTERS as readonly string[]).includes(filter ?? "")
      ? (filter as TranscriptFilter)
      : undefined,
  };
}

/** The page of what the run was launched with, which its Trace leads with: no line of its transcript. */
export const INPUT_LINE = "input";

/** How many fields it was launched with. */
export const inputCount = ({ input }: Pick<EnrichedRun, "input">): number =>
  Object.keys(asRecord(input)).length;

/** The title of a line's page: what a call did, and on what; what any other line says that it is. */
export function lineTitle(item: TranscriptItem, t: TranscriptTranslate): string {
  switch (item.kind) {
    case "tool": {
      const { label, idText } = toolCallText(item, t);
      return [label, idText].filter(Boolean).join(" · ");
    }
    case "message":
      return messageText(item, t);
    case "reasoning":
      // Its line says its first words, which its page would say twice.
      return t("reasoning.done");
    case "client_result":
      return item.answer ? t("transcript.question.answer") : item.name;
    case "step":
      return stepText(item.step, t).label;
    case "preparing":
      return preparingText(item, t);
  }
}

/** The ids of the lines of `items` that open as a page: all but what is still written. */
export const lineIds = (items: readonly TranscriptItem[]): string[] =>
  items.flatMap((item) => (isUnwritten(item) ? [] : [item.id]));

/** What a Trace is exported as. */
export interface TraceExport {
  filename: string;
  content: unknown;
}

/** The transcript export: its entries as the API returns them, and the file it downloads as. */
export function transcriptExport(
  runId: string,
  entries: readonly PublicTranscriptEntry[],
): TraceExport {
  return { filename: `run-${runId}-transcript.json`, content: { runId, entries } };
}

/** Line `id` of `items`; the id of an entry names its first line, or the call it answers. */
export const lineAt = (items: readonly TranscriptItem[], id: string): TranscriptItem | undefined =>
  items.find((item) => item.id === id) ??
  items.find(
    (item) => item.entryId === id || (item.kind === "tool" && item.responseEntryId === id),
  );

/** The Trace of the run page at `path`, open on line `id`. */
export const lineLink = (path: string, id: string): string =>
  `${path}?${new URLSearchParams({ [ENTRY_PARAM]: id })}${RUN_TRACE_HASH}`;
