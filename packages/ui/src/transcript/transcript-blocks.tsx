// SPDX-License-Identifier: Apache-2.0

/**
 * How each block of a transcript is drawn, wherever `TranscriptBlocks` lays it out: a run's Journal
 * or its Trace, a chat reply inside assistant-ui's message, a nested run on its rail. One rule for
 * all; what a host adds goes through its {@link TranscriptSlots}, never a second renderer.
 */

import * as React from "react";
import { ActivityGroup } from "./activity-group.tsx";
import { ExternalToolBlock, type ExternalToolFacts } from "./external-tool-block.tsx";
import { LogBlock, MessageBlock } from "./message-block.tsx";
import { NestedRunBlock, type NestedRunBlockProps } from "./nested-run.tsx";
import { ReasoningBlock, ReasoningText } from "./reasoning-block.tsx";
import { runCallOf } from "./run-call.ts";
import { RunsTogether } from "./runs-together.tsx";
import { StepRow } from "./step-row.tsx";
import type { AgentGlyph } from "./subject-glyph.tsx";
import { InstructionsBlock } from "./instructions-block.tsx";
import { PreparingCallsLine, ToolCallLine, type ToolCallLineProps } from "./tool-call-line.tsx";
import {
  activityRunning,
  blockInHand,
  isAgentLog,
  openBlocks,
  type ClientResultItem,
  type MessageItem,
  type TranscriptBlock,
  type TranscriptItem,
  type ToolCallItem,
} from "./transcript-rows.ts";

/** What a host draws in place of, or around, the shared lines. Each is optional. */
export interface TranscriptSlots {
  /**
   * A text the model wrote (the chat's own answer: assistant-ui's streamed part). Default:
   * {@link MessageBlock}, markdown through the app's renderer.
   */
  text?: (item: MessageItem) => React.ReactNode;
  /** A call's line, given the props of the default one to pass on, extend or wrap. */
  toolLine?: (props: ToolCallLineProps) => React.ReactNode;
  /** What a call keeps in view whatever its activity's fold (a connect card, a created package). */
  breakout?: (item: ToolCallItem) => React.ReactNode;
  /** An activity leads with its icon, as the other lines of a rail do; else it starts on the column's edge. */
  activityIcon?: boolean;
  /**
   * A call naming a run, given the props of the default block to pass on with what the host says
   * of the run (its title, its link, its files).
   */
  run?: (props: NestedRunBlockProps) => React.ReactNode;
  /** A question to the person, unless it was refused. Default: the line of a call. */
  question?: (item: ToolCallItem) => React.ReactNode;
  /** Opens the run's structured output, whose line is then a button. */
  onOpenOutput?: (() => void) | undefined;
}

export interface BlockRendering {
  /** What the reader opened or closed, by block or item id; the rest follows {@link openBlocks}. */
  open: Readonly<Record<string, boolean>>;
  onOpenChange: (id: string, open: boolean) => void;
  /** The transcript still grows: it is on one of its blocks ({@link blockInHand}). */
  running: boolean;
  /** Ends the line of the activity it is on: a turn's own transcript has one, never a run's inside it. */
  loader?: React.ReactNode;
  /** The item a link names: its line is marked, and open. */
  focusItemId?: TranscriptItem["id"] | null | undefined;
  itemActions?: ((item: TranscriptItem) => React.ReactNode) | undefined;
  /** What the host knows of an external tool's call or result, or of an answer; without it, its block says none of it. */
  externalTool?: ((item: ToolCallItem | ClientResultItem) => ExternalToolFacts) | undefined;
  agentGlyph?: AgentGlyph | undefined;
  slots?: TranscriptSlots | undefined;
}

/**
 * The function drawing one block of `blocks`. `autoOpen` is the reader's preference
 * (`activity-auto-open.ts`), read by the component that draws, never handed by a host.
 */
export function blockRenderer(
  blocks: readonly TranscriptBlock[],
  state: BlockRendering,
  autoOpen: boolean,
): (block: TranscriptBlock) => React.ReactNode {
  const { open, onOpenChange, running, focusItemId, itemActions, externalTool } = state;
  const { loader, agentGlyph, slots } = state;
  const opened = openBlocks(blocks, { open, running, autoOpen, focusItemId });
  const inHand = running ? blockInHand(blocks).block : undefined;

  const itemOpen = (item: TranscriptItem) => open[item.id] ?? item.id === focusItemId;

  const line = (item: TranscriptItem, body: React.ReactNode) => {
    const actions = itemActions?.(item);
    return (
      <div
        data-item-id={item.id}
        aria-current={item.id === focusItemId || undefined}
        tabIndex={item.id === focusItemId ? -1 : undefined}
        className="group/line aria-[current]:bg-accent/60 relative flex min-w-0 items-start gap-2 rounded-md outline-none aria-[current]:-mx-1.5 aria-[current]:px-1.5"
      >
        <div className="min-w-0 flex-1">{body}</div>
        {actions ? (
          // Over the line's end under a mouse, which alone shows them: they take no room from the text.
          <div className="desktop-pointer:absolute desktop-pointer:top-0 desktop-pointer:right-0 desktop-pointer:bg-card desktop-pointer:opacity-0 desktop-pointer:group-hover/line:opacity-100 desktop-pointer:group-focus-within/line:opacity-100 flex shrink-0 items-center rounded-md">
            {actions}
          </div>
        ) : null}
      </div>
    );
  };

  const toolLine = (item: ToolCallItem) => {
    const props: ToolCallLineProps = {
      item,
      open: itemOpen(item),
      onOpenChange: (next) => onOpenChange(item.id, next),
      agentGlyph,
    };
    return slots?.toolLine ? slots.toolLine(props) : <ToolCallLine {...props} />;
  };

  const externalToolLine = (item: ToolCallItem | ClientResultItem) =>
    line(item, <ExternalToolBlock item={item} {...externalTool?.(item)} />);

  const renderItem = (item: TranscriptItem): React.ReactNode => {
    switch (item.kind) {
      case "message":
        if (item.role !== "assistant") {
          return line(
            item,
            <InstructionsBlock
              item={item}
              open={itemOpen(item)}
              onOpenChange={(next) => onOpenChange(item.id, next)}
            />,
          );
        }
        return line(item, slots?.text ? slots.text(item) : <MessageBlock item={item} />);
      case "reasoning":
        return line(
          item,
          <ReasoningBlock
            item={item}
            open={itemOpen(item)}
            onOpenChange={(next) => onOpenChange(item.id, next)}
          />,
        );
      case "client_result":
        return externalToolLine(item);
      case "tool": {
        if (item.client) return externalToolLine(item);
        if (item.question && item.state !== "error" && slots?.question) {
          return line(item, slots.question(item));
        }
        const call = runCallOf(item);
        if (!call) return line(item, toolLine(item));
        const props: NestedRunBlockProps = {
          item,
          call,
          open: open[item.id],
          onOpenChange: (next) => onOpenChange(item.id, next),
          aroundRunning: running,
          breakout: slots?.breakout?.(item),
          agentGlyph,
        };
        return line(item, slots?.run ? slots.run(props) : <NestedRunBlock {...props} />);
      }
      case "preparing":
        return line(item, <PreparingCallsLine item={item} />);
      case "step":
        if (isAgentLog(item)) return line(item, <LogBlock item={item} />);
        return line(
          item,
          <StepRow
            item={item}
            onOpen={item.step.type === "output" ? slots?.onOpenOutput : undefined}
          />,
        );
    }
  };

  return (block) => {
    switch (block.kind) {
      case "activity": {
        const breakouts = slots?.breakout
          ? block.items.flatMap((item) => {
              if (item.kind !== "tool") return [];
              const node = slots.breakout!(item);
              return node ? [<React.Fragment key={item.id}>{node}</React.Fragment>] : [];
            })
          : [];
        // Without a call, the activity's line reads as its reasoning's label: the text alone.
        const alone = block.items.every((item) => item.kind === "reasoning");
        return (
          <ActivityGroup
            block={block}
            open={opened.has(block.id)}
            onOpenChange={(next) => onOpenChange(block.id, next)}
            renderItem={(item) =>
              alone && item.kind === "reasoning"
                ? line(item, <ReasoningText item={item} className="pb-2" />)
                : renderItem(item)
            }
            running={block === inHand || activityRunning(block.items)}
            loader={block === inHand ? loader : null}
            icon={slots?.activityIcon}
            breakout={breakouts.length > 0 ? breakouts : null}
            agentGlyph={agentGlyph}
          />
        );
      }
      case "runs":
        return (
          <RunsTogether block={block}>
            {block.items.map((item) => (
              <React.Fragment key={item.id}>{renderItem(item)}</React.Fragment>
            ))}
          </RunsTogether>
        );
      default:
        return renderItem(block);
    }
  };
}
