// SPDX-License-Identifier: Apache-2.0

/**
 * A transcript's blocks ({@link transcriptBlocks}) one after the other, in the flow of what holds
 * them: a chat reply, a nested run on its rail, a part of a run's Journal. Under a
 * {@link TranscriptScrollContext}, only those near what is on screen are mounted, so that a run of
 * thousands of entries stays light.
 */

import * as React from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { useActivityAutoOpenEnabled } from "./activity-auto-open.ts";
import { blockRenderer, type BlockRendering } from "./transcript-blocks.tsx";
import { blockHoldsItem, blockKey, type TranscriptBlock } from "./transcript-rows.ts";
import { TranscriptScrollContext } from "./transcript-scroll.ts";

export function TranscriptBlocks({
  blocks,
  className,
  ...state
}: BlockRendering & { blocks: readonly TranscriptBlock[]; className?: string }) {
  const render = blockRenderer(blocks, state, useActivityAutoOpenEnabled());
  const scroll = React.useContext(TranscriptScrollContext);
  return (
    <div className={className}>
      {scroll ? (
        <WindowedBlocks
          blocks={blocks}
          render={render}
          scroller={scroll.element}
          focusItemId={state.focusItemId}
        />
      ) : (
        // Keyed by place: blocks only grow at the tail, and a block's id changes when its first
        // item is stored (a streamed text), which must not remount the cards it keeps.
        blocks.map((block, index) => <React.Fragment key={index}>{render(block)}</React.Fragment>)
      )}
    </div>
  );
}

/** Height assumed of the scroller before it is measured. */
const INITIAL_RECT = { width: 0, height: 600 };
/** Whoever provides the scroller moves it, and holds the reader's place as heights are measured. */
const noScroll = () => {};
const neverAdjusts = () => false;

function WindowedBlocks({
  blocks,
  render,
  scroller,
  focusItemId,
}: {
  blocks: readonly TranscriptBlock[];
  render: (block: TranscriptBlock) => React.ReactNode;
  scroller: HTMLElement | null;
  focusItemId: BlockRendering["focusItemId"];
}) {
  const listRef = React.useRef<HTMLDivElement>(null);
  // How far the list starts in what is scrolled: what stands before it moves it.
  const [offset, setOffset] = React.useState(0);
  React.useLayoutEffect(() => {
    const list = listRef.current;
    const content = scroller?.firstElementChild;
    if (!list || !scroller || !content) return;
    const observer = new ResizeObserver(() =>
      setOffset(
        Math.round(
          list.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top +
            scroller.scrollTop,
        ),
      ),
    );
    observer.observe(content);
    return () => observer.disconnect();
  }, [scroller]);

  // Mounted wherever the reader is: the line a link names, for the scroll to find it, and a
  // question, whose form may hold the focus.
  const kept = blocks.flatMap((block, index) =>
    block.kind === "tool" && block.question ? [index] : [],
  );
  if (focusItemId) kept.push(blocks.findIndex((block) => blockHoldsItem(block, focusItemId)));

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: blocks.length,
    // A measured height belongs to its block, not its position: a filter moves blocks.
    getItemKey: (index) => blockKey(blocks[index]!),
    getScrollElement: () => scroller,
    estimateSize: () => 40,
    overscan: 10,
    initialRect: INITIAL_RECT,
    scrollMargin: offset,
    scrollToFn: noScroll,
    rangeExtractor: (range) =>
      [...new Set([...defaultRangeExtractor(range), ...kept])]
        .filter((index) => index >= 0 && index < range.count)
        .sort((a, b) => a - b),
  });
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = neverAdjusts;

  const rows = virtualizer.getVirtualItems();
  const end = rows[rows.length - 1]?.end ?? offset;
  return (
    // A run named by a line is drawn whole inside its row.
    <TranscriptScrollContext value={null}>
      {/* In the flow, over the room of those not mounted: a row has its height before it is measured. */}
      <div
        ref={listRef}
        className="flow-root"
        style={{ paddingBottom: offset + virtualizer.getTotalSize() - end }}
      >
        {rows.map((row, at) => (
          <div
            key={row.key}
            data-index={row.index}
            ref={virtualizer.measureElement}
            className="flow-root"
            style={{ marginTop: row.start - (rows[at - 1]?.end ?? offset) }}
          >
            {render(blocks[row.index]!)}
          </div>
        ))}
      </div>
    </TranscriptScrollContext>
  );
}
