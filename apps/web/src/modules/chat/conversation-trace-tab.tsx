// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useState, type Dispatch } from "react";
import { ListTreeIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TracedReply } from "@appstrate/module-chat/conversation-trace";
import type { ThreadItem } from "@appstrate/module-chat/ui";
import { ActivityOpening } from "@appstrate/ui/transcript/activity-line";
import { callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { CallLine, CallName } from "@appstrate/ui/transcript/call-step";
import { NestedRunBlock, type NestedRunBlockProps } from "@appstrate/ui/transcript/nested-run";
import type { ToolCallItem, TranscriptItem } from "@appstrate/ui/transcript/rows";
import {
  isFailedRunStatus,
  isTerminalRunStatus,
  runCallOf,
} from "@appstrate/ui/transcript/run-call";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { AgentTile } from "../../components/agent-line";
import { RunTraceSkeleton } from "../../components/loading-skeletons";
import { EmptyState, ErrorState } from "../../components/page-states";
import { TraceView, type TraceGroup } from "../../components/run-detail/trace-view";
import { RunDuration } from "../../components/run-duration";
import { RowSpaceName } from "../../components/run-row";
import { SkeletonLine } from "../../components/skeleton-line";
import { TranscriptReadError } from "../../components/transcript-read-error";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import type { TreeRun } from "../../hooks/use-run-tree";
import type { TraceExport } from "../../lib/run-trace";
import type { ThreadStart } from "../../lib/thread-scroll";
import { ConversationLine } from "./conversation-line-page";
import {
  lineRead,
  type ConversationSidebarAction,
  type ConversationSidebarState,
  type PanelPage,
} from "./conversation-sidebar-state";
import { useConversationAgentNames } from "./use-conversation-lists";
import { useConversationReplies } from "./use-conversation-messages";

/** « Réponse 2 », what it answers, and how long it took. */
function ReplyHeading({
  reply: { number, asked },
  run,
}: {
  reply: TracedReply;
  run: TreeRun | undefined;
}) {
  const { t } = useTranslation("chat");
  return (
    <div className="flex items-baseline gap-2 pt-4 pb-1">
      <h3 className="shrink-0 text-sm font-semibold">{t("context.trace.reply", { number })}</h3>
      <p className="text-muted-foreground min-w-0 flex-1 truncate text-xs" title={asked}>
        {asked}
      </p>
      {run ? (
        <RunDuration
          status={run.status}
          startedAt={run.started_at}
          duration={run.duration}
          className="shrink-0"
        />
      ) : null}
    </div>
  );
}

/** An agent the assistant launched, on one line that opens its page. */
function LaunchedAgentLine({
  run,
  spaced,
  onOpen,
}: {
  run: TreeRun;
  /** It names its space. */
  spaced: boolean;
  onOpen: NestedRunBlockProps["onOpen"];
}) {
  const { t } = useTranslation(["chat", "common"]);
  const names = useConversationAgentNames();
  const over = isTerminalRunStatus(run.status);
  return (
    <CallLine
      lead={<AgentTile run={run} names={names} className="size-4 rounded-sm" />}
      control={
        <ActivityOpening onOpen={onOpen}>
          <CallName label={names.agentName(run)} running={!over} />
        </ActivityOpening>
      }
      trailing={
        <>
          {spaced ? <RowSpaceName spaceId={run.spaceId} /> : null}
          <span className="shrink-0 text-xs tabular-nums">
            {/* Its calls are not counted again at each one while it goes. */}
            {over && run.tool_call_count
              ? `${t("context.trace.calls", { count: run.tool_call_count })} · `
              : null}
            <RunDuration
              status={run.status}
              startedAt={run.started_at}
              duration={run.duration}
              className="text-inherit"
            />
          </span>
        </>
      }
      failure={
        isFailedRunStatus(run.status) ? { label: t(`common:status.${run.status}`) } : undefined
      }
    />
  );
}

/** What it answers and what each reply recorded, as the API returns them. */
const conversationExport = (
  conversationId: string,
  replies: readonly TracedReply[],
): TraceExport => ({
  filename: `conversation-${conversationId}-transcript.json`,
  content: {
    conversationId,
    replies: replies.map(({ runId, items: [first], entries }) => ({
      runId,
      asked: first?.kind === "message" && first.toAssistant ? first.parts : null,
      entries,
    })),
  },
});

function Trace({
  conversationId,
  replies,
  whole,
  runs,
  reading,
  spanning,
  asked,
  over,
  missing,
  onShowInThread,
  dispatch,
}: Omit<ReturnType<typeof useConversationReplies>, "replies" | "failure"> & {
  conversationId: string;
  replies: readonly TracedReply[];
  /** The reply it was asked for. */
  asked: string | undefined;
  /** The line opened, or gone back from. */
  over: string | null;
  /** "See in the thread" found nothing for it. */
  missing: boolean;
  onShowInThread: (item: ThreadItem) => void;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const words = useTranscriptWords();
  // As it opens: a reply that comes later does not move the reader.
  const [opensOn] = useState((): { id: string; start: ThreadStart } => {
    if (asked !== undefined) return { id: asked, start: "head" };
    const last = replies[replies.length - 1];
    return { id: last?.id ?? "", start: last && !last.running ? "head" : "end" };
  });
  const groups = useMemo(
    () =>
      replies.map((reply): TraceGroup => {
        const { id, items, running, runId } = reply;
        const run = runId === null ? undefined : runs.get(runId);
        return { id, items, running, heading: <ReplyHeading reply={reply} run={run} /> };
      }),
    [replies, runs],
  );
  // Stable, for the replies already written to be left as they are at each piece of the next.
  const openLine = useCallback(
    (item: TranscriptItem, among: string[] | undefined) => {
      const launched = item.kind === "tool" ? runCallOf(item)?.runId : undefined;
      const page: PanelPage =
        launched && runs.has(launched)
          ? { kind: "agent", id: launched }
          : { kind: "line", runId: null, id: item.id, among };
      dispatch({ type: "open-page", page });
    },
    [runs, dispatch],
  );
  const trailing = useCallback(
    (item: ToolCallItem) => (spanning ? <RowSpaceName spaceId={callSpaceOf(item)} /> : null),
    [spanning],
  );
  const runLine = useCallback(
    (props: NestedRunBlockProps) => {
      const { runId } = props.call;
      const run = runId === null ? undefined : runs.get(runId);
      if (run) return <LaunchedAgentLine run={run} spaced={spanning} onOpen={props.onOpen} />;
      return runId !== null && reading ? (
        <div className="desktop-pointer:h-8 flex h-10 items-center">
          <SkeletonLine className="w-40 text-sm" />
        </div>
      ) : (
        <NestedRunBlock {...props} />
      );
    },
    [runs, reading, spanning],
  );
  return (
    <TranscriptTextContext value={words}>
      <TraceView
        groups={groups}
        opensOn={opensOn}
        over={over}
        empty={<EmptyState message={t("context.trace.empty")} icon={ListTreeIcon} compact />}
        exported={whole ? () => conversationExport(conversationId, replies) : null}
        onOpenLine={openLine}
        renderLine={(id, among) => {
          const turn = (next: string) =>
            dispatch({ type: "open-page", page: { kind: "line", runId: null, id: next, among } });
          return (
            <ConversationLine
              nav={null}
              replies={replies}
              runs={runs}
              spanning={spanning}
              id={id}
              among={among}
              missing={missing}
              onShowInThread={onShowInThread}
              onTurn={turn}
              onOpenAgent={(agent) =>
                dispatch({ type: "open-page", page: { kind: "agent", id: agent } })
              }
            />
          );
        }}
        trailing={trailing}
        runLine={runLine}
      />
    </TranscriptTextContext>
  );
}

/** All that the conversation's replies recorded, one under the other: a run's Trace, a heading over each. */
export function ConversationTrace({
  conversationId,
  state,
  onShowInThread,
  dispatch,
}: {
  conversationId: string | null;
  state: ConversationSidebarState;
  /** "See in the thread": bring a call's line into view. */
  onShowInThread: (item: ThreadItem) => void;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const { replies, failure, ...read } = useConversationReplies(conversationId);
  if (conversationId === null) {
    return <EmptyState message={t("context.unsaved")} icon={ListTreeIcon} compact />;
  }
  if (failure) return <TranscriptReadError {...failure} compact />;
  if (replies === null) return <ErrorState compact />;
  if (replies === undefined) return <RunTraceSkeleton />;
  return (
    <Trace
      // Another conversation, or a reply asked for, starts afresh.
      key={`${conversationId}:${state.reply?.opening ?? 0}`}
      conversationId={conversationId}
      replies={replies}
      {...read}
      asked={state.reply?.id}
      over={lineRead(state, null)}
      missing={state.revealMissed}
      onShowInThread={onShowInThread}
      dispatch={dispatch}
    />
  );
}
