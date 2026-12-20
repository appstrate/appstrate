// SPDX-License-Identifier: Apache-2.0

/**
 * A transcript drawn as a list: its blocks ({@link transcriptBlocks}) virtualised in a scroll
 * container of its own, so a run of thousands of entries mounts only what is in view. Plain props
 * over public entries: the run Journal and the chat's run panel draw it alike.
 */

import * as React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "../cn.ts";
import { useActivityAutoOpenEnabled } from "./activity-auto-open.ts";
import type { AgentGlyph } from "./subject-glyph.tsx";
import { scrollPlan } from "./transcript-scroll.ts";
import { blockRenderer, type BlockRendering, type TranscriptSlots } from "./transcript-blocks.tsx";
import type { TranscriptBlock, TranscriptItem } from "./transcript-rows.ts";

export interface TranscriptViewProps {
  blocks: readonly TranscriptBlock[];
  /** What the reader opened or closed, by block or item id; the rest follows {@link openBlocks}. */
  open: Readonly<Record<string, boolean>>;
  onOpenChange: (id: string, open: boolean) => void;
  /** The transcript still grows: its last activity stays open, a call unanswered runs. */
  running: boolean;
  /** The entry the reader looks at (a link, its detail): its block opens, its line is marked. */
  focusEntryId?: string | null | undefined;
  /**
   * The entry a followed link names (at load, Back, Forward): the list scrolls to it once it is
   * held, and again whenever another is named. The list's own opening of a line is no anchor: it
   * must not move the list under the reader.
   */
  anchorEntryId?: string | null | undefined;
  /** Keep the newest line in view as lines arrive. */
  followTail?: boolean;
  /** The reader scrolled away from the end (`false`), or back to it (`true`). */
  onFollowTailChange?: ((follow: boolean) => void) | undefined;
  /** Controls at the end of an item's line (inspect, copy a link). */
  itemActions?: ((item: TranscriptItem) => React.ReactNode) | undefined;
  agentGlyph?: AgentGlyph | undefined;
  /** What the host draws in place of, or around, the shared lines. */
  slots?: TranscriptSlots | undefined;
  className?: string;
  style?: React.CSSProperties;
  "aria-label"?: string;
  /** Viewport assumed before the container is measured (a server render draws that much). */
  initialHeight?: number;
}

const AT_END_SLACK = 40;

export function TranscriptView({
  blocks,
  open,
  onOpenChange,
  running,
  focusEntryId,
  anchorEntryId,
  followTail = false,
  onFollowTailChange,
  itemActions,
  agentGlyph,
  slots,
  className,
  style,
  "aria-label": ariaLabel,
  initialHeight = 600,
}: TranscriptViewProps) {
  const scrollRef = React.useRef<HTMLDivElement>(null);
  // The anchor the list was last positioned on: a link names another, or one past the pages read.
  const positionedOn = React.useRef<string | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: blocks.length,
    // A measured height belongs to its block, not its position: folding moves blocks.
    getItemKey: (index) => blocks[index]!.id,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 40,
    overscan: 10,
    initialRect: { width: 0, height: initialHeight },
  });

  const leaveTail = React.useEffectEvent(() => onFollowTailChange?.(false));

  React.useEffect(() => {
    const plan = scrollPlan({
      blocks,
      anchorEntryId,
      positionedOn: positionedOn.current,
      followTail,
    });
    positionedOn.current = plan.positionedOn;
    if (plan.move?.to === "anchor") {
      // The tail would take the list back to the end on the next line.
      leaveTail();
      virtualizer.scrollToIndex(plan.move.index, { align: "center" });
    } else if (plan.move?.to === "tail") {
      virtualizer.scrollToIndex(blocks.length - 1, { align: "end" });
    }
  }, [blocks, anchorEntryId, followTail, virtualizer]);

  React.useEffect(() => {
    const element = scrollRef.current;
    if (!element || !onFollowTailChange) return;
    const onScroll = () => {
      const atEnd = element.scrollHeight - element.scrollTop - element.clientHeight < AT_END_SLACK;
      if (atEnd !== followTail) onFollowTailChange(atEnd);
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, [followTail, onFollowTailChange]);

  const renderBlock = blockRenderer(
    blocks,
    { open, onOpenChange, running, focusEntryId, itemActions, agentGlyph, slots },
    useActivityAutoOpenEnabled(),
  );

  return (
    // Virtualised lines mount as the list scrolls: a live region would announce them as new.
    <div
      ref={scrollRef}
      role="log"
      aria-live="off"
      aria-label={ariaLabel}
      className={cn("min-h-0 overflow-y-auto", className)}
      style={style}
    >
      <div style={{ height: virtualizer.getTotalSize(), width: "100%", position: "relative" }}>
        {virtualizer.getVirtualItems().map((row) => {
          const block = blocks[row.index]!;
          return (
            <div
              key={block.id}
              data-index={row.index}
              ref={virtualizer.measureElement}
              className="px-3"
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${row.start}px)`,
              }}
            >
              {renderBlock(block)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * A transcript's blocks one after the other, in the flow of the page: what a chat reply draws
 * inside its message and a nested run on its rail (`nested-run.tsx`), whatever holds them
 * scrolling them.
 */
export function TranscriptBlocks({
  blocks,
  className,
  ...state
}: BlockRendering & { blocks: readonly TranscriptBlock[]; className?: string }) {
  const render = blockRenderer(blocks, state, useActivityAutoOpenEnabled());
  return (
    <div className={className}>
      {/* Keyed by place: blocks only grow at the tail, and a block's id changes when its first
          item is stored (a streamed reasoning), which must not remount the cards it keeps. */}
      {blocks.map((block, index) => (
        <React.Fragment key={index}>{render(block)}</React.Fragment>
      ))}
    </div>
  );
}
