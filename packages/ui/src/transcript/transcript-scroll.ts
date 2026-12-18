// SPDX-License-Identifier: Apache-2.0

import { blockIndexOfEntry, type TranscriptBlock } from "./transcript-rows.ts";

/**
 * Where the list scrolls as its blocks or its anchor change: to the entry a followed link names
 * while the list was not yet positioned on it (it may arrive with a later page), else to the end
 * while the reader follows the tail. `positionedOn` is the anchor the list goes by afterwards: no
 * anchor forgets it, so following the same link again repositions.
 */
export function scrollPlan({
  blocks,
  anchorEntryId,
  positionedOn,
  followTail,
}: {
  blocks: readonly TranscriptBlock[];
  anchorEntryId: string | null | undefined;
  positionedOn: string | null;
  followTail: boolean;
}): {
  move: { to: "anchor"; index: number } | { to: "tail" } | null;
  positionedOn: string | null;
} {
  if (!anchorEntryId) return { move: tailPlan(blocks, followTail), positionedOn: null };
  if (positionedOn !== anchorEntryId) {
    const index = blockIndexOfEntry(blocks, anchorEntryId);
    if (index >= 0) return { move: { to: "anchor", index }, positionedOn: anchorEntryId };
  }
  return { move: tailPlan(blocks, followTail), positionedOn };
}

function tailPlan(blocks: readonly TranscriptBlock[], followTail: boolean) {
  return followTail && blocks.length > 0 ? ({ to: "tail" } as const) : null;
}
