// SPDX-License-Identifier: Apache-2.0

/** A run's Trace: the address of one of its lines, the filter it opens on, the file it exports. Pure. */

import { asRecord } from "@appstrate/core/safe-json";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import {
  isUnwritten,
  messageText,
  partItemId,
  preparingText,
  stepText,
  toolCallText,
  TRANSCRIPT_FILTERS,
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

/** The line whose page an address opens, for {@link lineAt}: its action's, else its entry's. */
export function addressedLine(search: string): string | undefined {
  const { entryId = null, action = null } = traceOpening(search);
  if (entryId === null) return undefined;
  return action === null ? entryId : partItemId(entryId, action);
}

/** Line `id` of `items`; an address that names an entry alone means the first line it holds. */
export const lineAt = (items: readonly TranscriptItem[], id: string): TranscriptItem | undefined =>
  items.find((item) => item.id === id) ?? lineOf(items, id, null);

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
