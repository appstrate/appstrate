// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState, type Dispatch, type ReactNode } from "react";
import { ListTreeIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TracedReply } from "@appstrate/module-chat/conversation-trace";
import { ActivityChevron, ActivityTrigger } from "@appstrate/ui/transcript/activity-line";
import { callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { CallLine, CallName } from "@appstrate/ui/transcript/call-step";
import { NestedRunBlock } from "@appstrate/ui/transcript/nested-run";
import { isFailedRunStatus, isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { AgentTile } from "../../components/agent-line";
import { RunTraceSkeleton } from "../../components/loading-skeletons";
import { EmptyState, ErrorState } from "../../components/page-states";
import { TraceView, type LeftLine, type TraceGroup } from "../../components/run-detail/trace-view";
import { RunDuration } from "../../components/run-duration";
import { RowSpaceName } from "../../components/run-row";
import { SkeletonLine } from "../../components/skeleton-line";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import type { ThreadStart } from "../../lib/thread-scroll";
import {
  leftLine,
  type ConversationSidebarAction,
  type ConversationSidebarState,
} from "./conversation-sidebar-state";
import {
  useConversationAgent,
  useConversationAgentNames,
  type ReplyRun,
} from "./use-conversation-lists";
import { useConversationReplies } from "./use-conversation-messages";

/** « Réponse 2 », what it answers, and how long it took. */
function ReplyHeading({
  reply: { number, asked },
  run,
}: {
  reply: TracedReply;
  run: ReplyRun | undefined;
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

/** An agent the assistant launched, on one line that opens its page; `unread`: the call's own line. */
function LaunchedAgentLine({
  runId,
  spaced,
  unread,
  onOpen,
}: {
  runId: string;
  /** It names its space. */
  spaced: boolean;
  unread: ReactNode;
  onOpen: () => void;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const names = useConversationAgentNames();
  const { query, run } = useConversationAgent(runId);
  if (!run) {
    return query.error ? (
      unread
    ) : (
      <div className="desktop-pointer:h-8 flex h-10 items-center">
        <SkeletonLine className="w-40 text-sm" />
      </div>
    );
  }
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

function Trace({
  conversationId,
  replies,
  runs,
  spaced,
  asked,
  left,
  dispatch,
}: {
  conversationId: string;
  replies: readonly TracedReply[];
  runs: ReadonlyMap<string, ReplyRun>;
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
  return (
    <TranscriptTextContext value={words}>
      <TraceView
        groups={groups}
        opensOn={opensOn}
        left={left}
        empty={<EmptyState message={t("context.trace.empty")} icon={ListTreeIcon} compact />}
        exported={() => ({
          filename: `conversation-${conversationId}-transcript.json`,
          json: `${JSON.stringify(
            {
              conversationId,
              replies: replies.map(({ runId, asked, entries }) => ({ runId, asked, entries })),
            },
            null,
            2,
          )}\n`,
        })}
        onOpenLine={(id, among) =>
          dispatch({ type: "open-page", page: { kind: "line", runId: null, id, among } })
        }
        trailing={(item) => (spaced ? <RowSpaceName spaceId={callSpaceOf(item)} /> : null)}
        runLine={(props) => {
          const { runId } = props.call;
          const line = <NestedRunBlock {...props} />;
          return runId === null ? (
            line
          ) : (
            <LaunchedAgentLine
              runId={runId}
              spaced={spaced}
              unread={line}
              onOpen={() => dispatch({ type: "open-page", page: { kind: "agent", id: runId } })}
            />
          );
        }}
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
  const { replies, runs, spanning, error } = useConversationReplies(conversationId);
  if (conversationId === null) {
    return <EmptyState message={t("context.unsaved")} icon={ListTreeIcon} compact />;
  }
  if (error || replies === null) return <ErrorState error={error ?? undefined} compact />;
  if (replies === undefined) return <RunTraceSkeleton />;
  return (
    <Trace
      // Another conversation, or a reply asked for, starts afresh.
      key={`${conversationId}:${state.reply?.opening ?? 0}`}
      conversationId={conversationId}
      replies={replies}
      runs={runs}
      spaced={spanning}
      asked={state.reply?.id}
      left={leftLine(state, null)}
      dispatch={dispatch}
    />
  );
}
