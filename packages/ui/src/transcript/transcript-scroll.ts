// SPDX-License-Identifier: Apache-2.0

import { blockIndexOfEntry, type TranscriptBlock } from "./transcript-rows.ts";

/**
 * Where the list scrolls as its blocks or its link change: to the entry the link names while the
 * list was not yet positioned on it (it may arrive with a later page), else to the end while the
 * reader follows the tail.
 */
export function scrollPlan({
  blocks,
  focusEntryId,
  positionedOn,
  followTail,
}: {
  blocks: readonly TranscriptBlock[];
  focusEntryId: string | null | undefined;
  positionedOn: string | null;
  followTail: boolean;
}): { to: "anchor"; index: number } | { to: "tail" } | null {
  if (blocks.length === 0) return null;
  if (focusEntryId && positionedOn !== focusEntryId) {
    const index = blockIndexOfEntry(blocks, focusEntryId);
    if (index >= 0) return { to: "anchor", index };
  }
  return followTail ? { to: "tail" } : null;
}
