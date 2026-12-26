// SPDX-License-Identifier: Apache-2.0

/**
 * How each block of a transcript is drawn, whoever lays the blocks out: the virtualised
 * `TranscriptView` (the run Journal) and the flat `TranscriptBlocks` (a chat reply inside
 * assistant-ui's message, a nested run on its rail). One rule for all; what a host
 * adds goes through its {@link TranscriptSlots}, never a second renderer.
 */

import * as React from "react";
import { cn } from "../cn.ts";
import { ActivityGroup, type ActivityGroupProps } from "./activity-group.tsx";
import { ExternalToolBlock, type ExternalToolFacts } from "./external-tool-block.tsx";
import { LogBlock, MessageBlock } from "./message-block.tsx";
import { NestedRunBlock, type NestedRunBlockProps } from "./nested-run.tsx";
import { ReasoningBlock, ReasoningText } from "./reasoning-block.tsx";
import { runCallOf } from "./run-call.ts";
import { RunsTogether } from "./runs-together.tsx";
import { StepRow, StepsGroup } from "./step-row.tsx";
import type { AgentGlyph } from "./subject-glyph.tsx";
import { SystemInstructionsBlock } from "./system-instructions-block.tsx";
import { PreparingCallsLine, ToolCallLine, type ToolCallLineProps } from "./tool-call-line.tsx";
import {
  activityRunning,
  blockInHand,
  isAgentLog,
  itemHoldsEntry,
  openBlocks,
  type ActivityBlock,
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
  /** An activity's lead and what follows its label; `waitedOn`: {@link blockInHand}. */
  activity?: (
    block: ActivityBlock,
    waitedOn: boolean,
  ) => Pick<ActivityGroupProps, "lead" | "runningTrailing"> | undefined;
  /**
   * A call naming a run, given the props of the default block to pass on with what the host says
   * of the run (its title, its link, its files); `waitedOn`: {@link blockInHand}.
   */
  run?: (props: NestedRunBlockProps, waitedOn: boolean) => React.ReactNode;
  /** A question to the person (the chat's card). Default: the line of a call. */
  question?: (item: ToolCallItem) => React.ReactNode;
}

export interface BlockRendering {
  /** What the reader opened or closed, by block or item id; the rest follows {@link openBlocks}. */
  open: Readonly<Record<string, boolean>>;
  onOpenChange: (id: string, open: boolean) => void;
  /** The transcript still grows: it is on one of its blocks ({@link blockInHand}). */
  running: boolean;
  focusEntryId?: string | null | undefined;
  itemActions?: ((item: TranscriptItem) => React.ReactNode) | undefined;
  /** What the host knows of an external tool's call or result; without it, its block says neither. */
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
  const { open, onOpenChange, running, focusEntryId, itemActions, externalTool } = state;
  const { agentGlyph, slots } = state;
  const opened = openBlocks(blocks, { open, running, autoOpen, focusEntryId });
  const inHand = running ? blockInHand(blocks) : undefined;

  const itemOpen = (item: TranscriptItem) =>
    open[item.id] ??
    (!!focusEntryId &&
      (item.kind === "tool" || (item.kind === "message" && item.role === "system")) &&
      itemHoldsEntry(item, focusEntryId));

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

  const toolLine = (item: ToolCallItem) => {
    const props: ToolCallLineProps = {
      item,
      open: itemOpen(item),
      onOpenChange: (next) => onOpenChange(item.id, next),
      agentGlyph,
    };
    return slots?.toolLine ? slots.toolLine(props) : <ToolCallLine {...props} />;
  };

  const externalToolLine = (item: ToolCallItem | ClientResultItem) => {
    const answer = item.kind === "client_result" && item.answer;
    return line(item, <ExternalToolBlock item={item} {...(answer ? {} : externalTool?.(item))} />);
  };

  const renderItem = (item: TranscriptItem, waitedOn = false): React.ReactNode => {
    switch (item.kind) {
      case "message":
        if (item.role === "system") {
          return line(
            item,
            <SystemInstructionsBlock
              item={item}
              open={itemOpen(item)}
              onOpenChange={(next) => onOpenChange(item.id, next)}
            />,
          );
        }
        return line(
          item,
          item.role === "assistant" && slots?.text ? (
            slots.text(item)
          ) : (
            <MessageBlock item={item} />
          ),
        );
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
        if (item.question && slots?.question) return line(item, slots.question(item));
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
        return line(item, slots?.run ? slots.run(props, waitedOn) : <NestedRunBlock {...props} />);
      }
      case "preparing":
        return line(item, <PreparingCallsLine item={item} />);
      case "step":
        return line(item, isAgentLog(item) ? <LogBlock item={item} /> : <StepRow item={item} />);
    }
  };

  return (block) => {
    switch (block.kind) {
      case "activity": {
        const waitedOn = block === inHand?.block;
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
            running={waitedOn || activityRunning(block.items)}
            {...slots?.activity?.(block, waitedOn)}
            breakout={breakouts.length > 0 ? breakouts : null}
            agentGlyph={agentGlyph}
          />
        );
      }
      case "steps":
        return (
          <StepsGroup
            block={block}
            open={opened.has(block.id)}
            onOpenChange={(next) => onOpenChange(block.id, next)}
            renderItem={(item) => renderItem(item)}
          />
        );
      case "runs":
        return (
          <RunsTogether block={block}>
            {block.items.map((item) => (
              <React.Fragment key={item.id}>
                {renderItem(item, item === inHand?.call)}
              </React.Fragment>
            ))}
          </RunsTogether>
        );
      default:
        return renderItem(block);
    }
  };
}
