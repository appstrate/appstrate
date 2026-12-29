// SPDX-License-Identifier: Apache-2.0

/** A run's Trace: the address of one of its lines, the filter it opens on, the file it exports. Pure. */

import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  partItemId,
  toolCallText,
  TRANSCRIPT_FILTERS,
  type ToolCallItem,
  type TranscriptFilter,
  type TranscriptItem,
} from "@appstrate/ui/transcript/rows";
import type { TranscriptTranslate } from "@appstrate/ui/transcript/transcript-text";
import { RUN_TRACE_HASH } from "./addresses";

/** The search parameter naming an entry: the Trace opens on its line. */
export const ENTRY_PARAM = "entry";

/** Qualifies {@link ENTRY_PARAM}: which of the entry's actions, by its place among its parts. */
export const ACTION_PARAM = "action";

/** The search parameter a run's overview opens the Trace on (`?traceFilter=errors`). */
export const TRACE_FILTER_PARAM = "traceFilter";

/** What a run's Trace opens on: a filter, or the line of an entry, of one of its actions. */
export interface TraceOpening {
  filter?: TranscriptFilter | undefined;
  entryId?: string | null;
  action?: string | null;
}

/** What an address opens the Trace on. A line it names is never hidden by a filter it also carries. */
export function traceOpening(search: string): TraceOpening {
  const params = new URLSearchParams(search);
  const entryId = params.get(ENTRY_PARAM);
  if (entryId !== null) return { entryId, action: params.get(ACTION_PARAM) };
  const filter = params.get(TRACE_FILTER_PARAM);
  return {
    filter: (TRANSCRIPT_FILTERS as readonly string[]).includes(filter ?? "")
      ? (filter as TranscriptFilter)
      : undefined,
  };
}

/** The title of a call's page: what it did, and on what. */
export function callTitle(call: ToolCallItem, t: TranscriptTranslate): string {
  const { label, idText } = toolCallText(call, t);
  return [label, idText].filter(Boolean).join(" · ");
}

/** The ids of the calls of `items`. */
export const callIds = (items: readonly TranscriptItem[]): string[] =>
  items.flatMap((item) => (item.kind === "tool" ? [item.id] : []));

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

/** The line of entry `entryId` among `items`, the one of its action at `action` when it holds it. */
export function lineOf(
  items: readonly TranscriptItem[],
  entryId: string | null,
  action: string | null,
): TranscriptItem | undefined {
  if (entryId === null) return undefined;
  const held = items.filter(
    (item) =>
      item.entryId === entryId || (item.kind === "tool" && item.responseEntryId === entryId),
  );
  return held.find((item) => action !== null && item.id === partItemId(entryId, action)) ?? held[0];
}

/** The line of the call an address names: its page opens. Any other entry is read on its line. */
export function addressedCall(search: string): string | undefined {
  const { entryId = null, action = null } = traceOpening(search);
  return entryId === null || action === null ? undefined : partItemId(entryId, action);
}

/** The Trace of the run page at `path`, open on an entry's line, or on that of one of its actions. */
export function entryLink(
  path: string,
  { kind, id, entryId }: Pick<TranscriptItem, "kind" | "id"> & { entryId: string },
): string {
  const params = new URLSearchParams({
    [ENTRY_PARAM]: entryId,
    ...(kind === "tool" && { [ACTION_PARAM]: id.slice(partItemId(entryId, "").length) }),
  });
  return `${path}?${params}${RUN_TRACE_HASH}`;
}
