// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useState, type Dispatch } from "react";
import { ListTreeIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TracedReply } from "@appstrate/module-chat/conversation-trace";
import { ActivityChevron, ActivityTrigger } from "@appstrate/ui/transcript/activity-line";
import { callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { CallLine, CallName } from "@appstrate/ui/transcript/call-step";
import { NestedRunBlock, type NestedRunBlockProps } from "@appstrate/ui/transcript/nested-run";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { isFailedRunStatus, isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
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
import type { LeftLine, TraceExport } from "../../lib/run-trace";
import type { ThreadStart } from "../../lib/thread-scroll";
import {
  leftLine,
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
  onOpen: () => void;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const names = useConversationAgentNames();
  const over = isTerminalRunStatus(run.status);
  return (
    <CallLine
      lead={<AgentTile run={run} names={names} className="size-4 rounded-sm" />}
      control={
        <ActivityTrigger className="mr-auto" onClick={onOpen}>
          <CallName label={names.agentName(run)} running={!over} />
          <ActivityChevron />
        </ActivityTrigger>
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
  spaced,
  asked,
  left,
  dispatch,
}: {
  conversationId: string;
  replies: readonly TracedReply[];
  whole: boolean;
  runs: ReadonlyMap<string, TreeRun>;
  /** Some of `runs` are on their way. */
  reading: boolean;
  /** Each call names its space. */
  spaced: boolean;
  /** The reply it was asked for. */
  asked: string | undefined;
  left: LeftLine;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const words = useTranscriptWords();
  // As it opens: a reply that comes later does not move the reader.
  const [opensOn] = useState((): { id: string; start: ThreadStart } => {
    if (asked !== undefined) return { id: asked, start: "head" };
    const last = replies[replies.length - 1];
    return last && !last.running ? { id: last.id, start: "head" } : { id: "", start: "end" };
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
  const openPage = useCallback(
    (page: PanelPage) => dispatch({ type: "open-page", page }),
    [dispatch],
  );
  const openLine = useCallback(
    (id: string, among: string[] | undefined) => openPage({ kind: "line", runId: null, id, among }),
    [openPage],
  );
  const trailing = useCallback(
    (item: ToolCallItem) => (spaced ? <RowSpaceName spaceId={callSpaceOf(item)} /> : null),
    [spaced],
  );
  const runLine = useCallback(
    (props: NestedRunBlockProps) => {
      const { runId } = props.call;
      const run = runId === null ? undefined : runs.get(runId);
      if (run) {
        const open = () => openPage({ kind: "agent", id: run.id });
        return <LaunchedAgentLine run={run} spaced={spaced} onOpen={open} />;
      }
      return runId !== null && reading ? (
        <div className="desktop-pointer:h-8 flex h-10 items-center">
          <SkeletonLine className="w-40 text-sm" />
        </div>
      ) : (
        <NestedRunBlock {...props} />
      );
    },
    [runs, reading, spaced, openPage],
  );
  return (
    <TranscriptTextContext value={words}>
      <TraceView
        groups={groups}
        opensOn={opensOn}
        left={left}
        empty={<EmptyState message={t("context.trace.empty")} icon={ListTreeIcon} compact />}
        exported={whole ? () => conversationExport(conversationId, replies) : null}
        onOpenLine={openLine}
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
  dispatch,
}: {
  conversationId: string | null;
  state: ConversationSidebarState;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const { replies, whole, runs, reading, spanning, failure } =
    useConversationReplies(conversationId);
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
      whole={whole}
      runs={runs}
      reading={reading}
      spaced={spanning}
      asked={state.reply?.id}
      left={leftLine(state, null)}
      dispatch={dispatch}
    />
  );
}
