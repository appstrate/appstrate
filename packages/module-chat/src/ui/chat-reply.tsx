// SPDX-License-Identifier: Apache-2.0

/**
 * An assistant reply, drawn by the shared transcript renderer (`TranscriptBlocks`) over its items
 * (`replyItems`), inside assistant-ui's message: the same lines, activities and nested runs as a
 * run's Journal, by the same rule. What the chat adds goes through the renderer's slots:
 * a text renders through assistant-ui's part at its index (streamed markdown, copy); a call's line
 * opens it in the context panel and says its space; a call keeps its card in view (connect,
 * created package, skill read); a question to the person is its card (`OwnQuestionCard`); a run is
 * followed live (`ChatRunBlock`), under it its agent's answer when the platform shows it as it is, or
 * its question to the person as a card. That the turn works is said under it (`ReplyFooter`).
 *
 * An activity opens as the reader sets it and when the context panel reveals one of its calls;
 * left alone, it follows the transcript's own rule (`openBlocks`), the one a run's Journal and a
 * nested run follow.
 */

import * as React from "react";
import { MessagePrimitive, useAuiState } from "@assistant-ui/react";
import { InfoIcon } from "lucide-react";
import {
  NestedRunHostContext,
  type NestedRunHost,
  type RunFacts,
} from "@appstrate/ui/transcript/nested-run-host";
import type { RunTranscriptPageReader } from "@appstrate/ui/transcript/run-transcript";
import type { TranscriptSlots } from "@appstrate/ui/transcript/transcript-blocks";
import { TranscriptBlocks } from "@appstrate/ui/transcript/transcript-view";
import { ToolCallLine, type ToolCallLineProps } from "@appstrate/ui/transcript/tool-call-line";
import { runCallOf } from "@appstrate/ui/transcript/run-call";
import {
  transcriptBlocks,
  type TranscriptBlock,
  type TranscriptItem,
} from "@appstrate/ui/transcript/rows";
import { SubjectStack as SharedSubjectStack } from "@appstrate/ui/transcript/subject-glyph";
import { TurnLoader } from "@appstrate/ui/transcript/turn-loader";
import { chatSourceOf, replyItems, turnEndOf } from "./chat-thread.ts";
import { turnStartOf } from "./turn-status.ts";
import { readTranscriptPage } from "./chat-route.ts";
import { MarkdownText, WholeMarkdownText } from "./markdown-text.tsx";
import { useChatHost, useChatTransport, type ChatTransport } from "./runtime-context.ts";
import { orgSpaceFromHeaders, requestInSpace, shownRunOf } from "./run-events.ts";
import {
  forgetRevealedToolCalls,
  REVEAL_RING_CLASS,
  useRevealAnchor,
  useRevealedToolCalls,
} from "./reveal-tool-call.ts";
import { CallBreakout } from "./call-breakouts.tsx";
import { callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { CallSpace } from "./call-space.tsx";
import { ChatRunBlock } from "./chat-run.tsx";
import { OwnQuestionCard } from "./question-card.tsx";
import { useRunFacts } from "./use-run-status.ts";
import { ProposalNoticeBlock, RunNoticeBlock } from "./run-notice.tsx";
import { KnownAgentGlyph } from "./agent-glyph.tsx";

/** A page of a run's transcript through the chat's transport, asked in the run's space. */
function transportPageReader(transport: ChatTransport): RunTranscriptPageReader {
  return (runId, { after, limit }, scope) => {
    const query = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) });
    return readTranscriptPage(
      requestInSpace(transport.request, scope.spaceId),
      `/api/runs/${encodeURIComponent(runId)}/transcript?${query}`,
    );
  };
}

/**
 * Where the runs a reply names are read, and their pages; `null` without an org. A conversation
 * read across spaces has no space of its own: each run is read in the space its call names.
 */
function useNestedRunHost(runs: ReadonlyMap<string, RunFacts>): NestedRunHost | null {
  const transport = useChatTransport();
  const { runHref } = useChatHost();
  return React.useMemo(() => {
    if (!transport) return null;
    const { orgId, spaceId, viewAs } = orgSpaceFromHeaders(transport.getHeaders());
    if (!orgId) return null;
    return {
      orgId,
      spaceId: spaceId ?? null,
      viewAs: viewAs ?? null,
      readPage: transportPageReader(transport),
      runs,
      runHref: ({ runId, spaceId: runSpace, packageId }) =>
        packageId ? runHref(packageId, runId, runSpace) : undefined,
    };
  }, [transport, runHref, runs]);
}

/** A call's line: its name opens it in the context panel; a search's count and its space follow. */
function ChatToolLine(props: ToolCallLineProps) {
  const { t, openThreadItem } = useChatHost();
  const { item } = props;
  const anchor = useRevealAnchor(item.id);
  const presentation = item.presentation;
  return (
    <div {...anchor} className={`rounded-sm ${REVEAL_RING_CLASS}`}>
      <ToolCallLine
        {...props}
        agentGlyph={KnownAgentGlyph}
        onOpen={() => openThreadItem({ kind: "call", id: item.id })}
        trailing={
          <>
            {presentation?.call === "search" ? (
              <span className="flex shrink-0 items-center gap-1.5 text-xs">
                <SharedSubjectStack subjects={presentation.items} agentGlyph={KnownAgentGlyph} />
                {t("tool.search.count", { count: presentation.count })}
              </span>
            ) : null}
            <CallSpace spaceId={callSpaceOf(item)} />
          </>
        }
      />
    </div>
  );
}

/** The item ids of the calls an activity block holds. */
function callItemIdsOf(block: TranscriptBlock): string[] {
  return block.kind === "activity"
    ? block.items.flatMap((item) => (item.kind === "tool" ? [item.id] : []))
    : [];
}

export function ChatReply() {
  const { t } = useChatHost();
  const source = useAuiState((s) => chatSourceOf(s.message));
  const reply = source?.role === "assistant" ? source : null;
  const items = React.useMemo(() => (reply ? replyItems(reply) : []), [reply]);
  const blocks = React.useMemo(() => transcriptBlocks(items), [items]);
  const running = reply?.running ?? false;
  const contentIndex = React.useMemo(
    () => new Map(items.map((item, index) => [item.id, index])),
    [items],
  );

  const [readerOpen, setReaderOpen] = React.useState<Record<string, boolean>>({});
  const { opened } = useRevealedToolCalls();
  const open = React.useMemo(() => {
    // What the reader set, by block or item id: the rest follows the transcript's own rule.
    const state: Record<string, boolean> = { ...readerOpen };
    for (const block of blocks) {
      if (callItemIdsOf(block).some((id) => opened.has(id))) state[block.id] = true;
    }
    return state;
  }, [blocks, readerOpen, opened]);
  const onOpenChange = React.useCallback(
    (id: string, next: boolean) => {
      setReaderOpen((prev) => ({ ...prev, [id]: next }));
      if (!next) {
        const block = blocks.find((candidate) => candidate.id === id);
        if (block) forgetRevealedToolCalls(callItemIdsOf(block));
      }
    },
    [blocks],
  );

  const slots = React.useMemo((): TranscriptSlots => {
    const textOf = (item: TranscriptItem, Text: () => React.ReactNode) => {
      const index = contentIndex.get(item.id);
      return index === undefined ? null : (
        <MessagePrimitive.PartByIndex index={index} components={{ Text }} />
      );
    };
    return {
      text: (item) => textOf(item, MarkdownText),
      toolLine: (props) => <ChatToolLine {...props} />,
      breakout: (item) => <CallBreakout item={item} />,
      question: (item) => <OwnQuestionCard item={item} />,
      run: (props) => (
        <ChatRunBlock
          props={props}
          answer={
            shownRunOf(props.item.response?.response).answer !== null
              ? textOf(props.item, WholeMarkdownText)
              : null
          }
        />
      ),
    };
  }, [contentIndex]);
  const calls = React.useMemo(
    () => items.flatMap((item) => (item.kind === "tool" ? (runCallOf(item) ?? []) : [])),
    [items],
  );
  const host = useNestedRunHost(useRunFacts(calls));
  const startedAt = useAuiState((s) => turnStartOf(s.thread.messages, s.message.index));
  const cancelled = useAuiState((s) => turnEndOf(s.message)?.finishReason === "cancelled");
  const stepLimit = useAuiState((s) => turnEndOf(s.message)?.toolStepBudgetReached === true);

  const { runNotice, proposalNotice } = reply?.end ?? {};

  if (!reply) return null;
  return (
    <NestedRunHostContext value={host}>
      <TranscriptBlocks
        blocks={blocks}
        open={open}
        onOpenChange={onOpenChange}
        running={running}
        loader={<TurnLoader startedAt={startedAt} />}
        agentGlyph={KnownAgentGlyph}
        slots={slots}
      />
      {runNotice ? <RunNoticeBlock notice={runNotice} /> : null}
      {proposalNotice ? <ProposalNoticeBlock notice={proposalNotice} /> : null}
      {cancelled ? (
        <div className="text-muted-foreground my-2 flex items-center gap-2 text-xs" role="status">
          <InfoIcon className="size-3.5 shrink-0" />
          <span>{t("turn.notice.cancelled")}</span>
        </div>
      ) : null}
      {stepLimit ? (
        <div className="text-muted-foreground my-2 flex items-center gap-2 text-xs" role="status">
          <InfoIcon className="size-3.5 shrink-0" />
          <span>{t("turn.notice.stepLimit")}</span>
        </div>
      ) : null}
    </NestedRunHostContext>
  );
}
