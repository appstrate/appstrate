// SPDX-License-Identifier: Apache-2.0

/**
 * A transcript drawn as a list: its blocks ({@link transcriptBlocks}) virtualised in a scroll
 * container of its own, so a run of thousands of entries mounts only what is in view. Plain props
 * over public entries: the run Journal and the chat's run panel draw it alike.
 */

import * as React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "../cn.ts";
import { ActivityGroup } from "./activity-group.tsx";
import { MessageBlock } from "./message-block.tsx";
import { ReasoningBlock } from "./reasoning-block.tsx";
import { StepRow, StepsGroup } from "./step-row.tsx";
import type { AgentGlyph } from "./subject-glyph.tsx";
import { ToolCallLine } from "./tool-call-line.tsx";
import {
  blockIndexOfEntry,
  itemHoldsEntry,
  openBlocks,
  type TranscriptBlock,
  type TranscriptItem,
} from "./transcript-rows.ts";

export interface TranscriptViewProps {
  blocks: readonly TranscriptBlock[];
  /** What the reader opened or closed, by block or item id; the rest follows {@link openBlocks}. */
  open: Readonly<Record<string, boolean>>;
  onOpenChange: (id: string, open: boolean) => void;
  /** The transcript still grows: its last activity stays open, a call unanswered runs. */
  running: boolean;
  /** The entry a link names: its block opens, its line is marked and scrolled to on load. */
  focusEntryId?: string | null | undefined;
  /** Keep the newest line in view as lines arrive. */
  followTail?: boolean;
  /** The reader scrolled away from the end (`false`), or back to it (`true`). */
  onFollowTailChange?: ((follow: boolean) => void) | undefined;
  /** Controls at the end of an item's line (inspect, copy a link). */
  itemActions?: ((item: TranscriptItem) => React.ReactNode) | undefined;
  agentGlyph?: AgentGlyph | undefined;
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
  followTail = false,
  onFollowTailChange,
  itemActions,
  agentGlyph,
  className,
  style,
  "aria-label": ariaLabel,
  initialHeight = 600,
}: TranscriptViewProps) {
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const positioned = React.useRef(false);
  const opened = openBlocks(blocks, { open, running, focusEntryId });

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

  const focusIndex = React.useEffectEvent(() =>
    focusEntryId ? blockIndexOfEntry(blocks, focusEntryId) : -1,
  );

  React.useEffect(() => {
    if (blocks.length === 0) return;
    if (!positioned.current) {
      positioned.current = true;
      const anchor = focusIndex();
      if (anchor >= 0) {
        virtualizer.scrollToIndex(anchor, { align: "center" });
        return;
      }
    }
    if (followTail) virtualizer.scrollToIndex(blocks.length - 1, { align: "end" });
  }, [blocks, followTail, virtualizer]);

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

  const itemOpen = (item: TranscriptItem) =>
    open[item.id] ?? (!!focusEntryId && item.kind === "tool" && itemHoldsEntry(item, focusEntryId));

  const line = (item: TranscriptItem, body: React.ReactNode) => (
    <div
      data-entry-id={item.entryId ?? undefined}
      className={cn(
        "group/line flex min-w-0 items-start gap-2 rounded-md",
        focusEntryId && itemHoldsEntry(item, focusEntryId) && "bg-accent/60",
      )}
    >
      <div className="min-w-0 flex-1">{body}</div>
      {itemActions ? (
        <div className="desktop-pointer:opacity-0 desktop-pointer:group-hover/line:opacity-100 desktop-pointer:group-focus-within/line:opacity-100 flex shrink-0 items-center">
          {itemActions(item)}
        </div>
      ) : null}
    </div>
  );

  const renderItem = (item: TranscriptItem): React.ReactNode => {
    switch (item.kind) {
      case "message":
        return line(item, <MessageBlock item={item} />);
      case "reasoning":
        return line(
          item,
          <ReasoningBlock
            item={item}
            open={itemOpen(item)}
            onOpenChange={(next) => onOpenChange(item.id, next)}
          />,
        );
      case "tool":
        return line(
          item,
          <ToolCallLine
            item={item}
            open={itemOpen(item)}
            onOpenChange={(next) => onOpenChange(item.id, next)}
            agentGlyph={agentGlyph}
          />,
        );
      case "step":
        return line(item, <StepRow item={item} />);
    }
  };

  const renderBlock = (block: TranscriptBlock): React.ReactNode => {
    switch (block.kind) {
      case "activity":
        return (
          <ActivityGroup
            block={block}
            open={opened.has(block.id)}
            onOpenChange={(next) => onOpenChange(block.id, next)}
            renderItem={renderItem}
            agentGlyph={agentGlyph}
          />
        );
      case "steps":
        return (
          <StepsGroup
            block={block}
            open={opened.has(block.id)}
            onOpenChange={(next) => onOpenChange(block.id, next)}
            renderItem={renderItem}
          />
        );
      default:
        return renderItem(block);
    }
  };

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
