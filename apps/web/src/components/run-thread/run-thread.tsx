// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { ArrowDownRight } from "lucide-react";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { Exchange, MessageRun } from "../../hooks/use-run-conversation";
import { useRunThreadLink } from "../../hooks/use-run-page-href";
import { useNestedRunHost, useTranscriptWords } from "../../hooks/use-run-transcript";
import { conversationThread, newestOfBranch } from "../../lib/conversation-thread";
import { shownRunNumber } from "../../lib/run-title";
import type { ThreadScroll } from "../../lib/thread-scroll";
import { ThreadSkeleton } from "../loading-skeletons";
import { RunLine } from "../run-line";
import { RunsReadError } from "../runs-read-error";
import { ThreadPart, type ChooseVersion, type CurrentPart } from "./thread-part";
import { ThreadScroller } from "./thread-scroller";

/**
 * The exchange `run` is in, up to it: the runs it continues, then it, then the way to those that
 * continue it. Its transcripts are drawn as far as they are near the screen, and `scroll` alone
 * moves it.
 */
export function RunThread({
  run,
  exchange,
  next,
  current,
  anchorEntryId,
  scroll,
  hidden,
}: {
  run: EnrichedRun;
  exchange: Exchange;
  /** The runs that continue `run`, as far as they are known. */
  next: readonly MessageRun[];
  current: CurrentPart;
  /** The entry the thread is opened on. */
  anchorEntryId: string | null;
  scroll: ThreadScroll;
  /** Something else is read in its place, which it stays under. */
  hidden: boolean;
}) {
  const { t } = useTranslation("agents");
  const navigate = useNavigate();
  const threadLink = useRunThreadLink();
  const words = useTranscriptWords("runs");
  const host = useNestedRunHost(run.spaceId, undefined);

  const goes = !isTerminalRunStatus(run.status);
  const waits = run.status === "input_required" && !run.answered;
  const { answering } = current;
  useLayoutEffect(() => {
    if (answering) scroll.toQuestion(run.id);
  }, [answering, scroll, run.id]);

  const { runs, loading, failure } = exchange;
  // What it continues is missing from a list that was read, never for want of one.
  const turns = exchange.known
    ? conversationThread(runs, run.id)
    : [{ message: run, gap: null, choices: [run] }];
  const choose: ChooseVersion = (to, step, held) => {
    const version = newestOfBranch(runs, to);
    const href = version && threadLink(version);
    if (!href) return;
    scroll.hold(held.from, held.at, step);
    void navigate(href, { replace: true });
  };

  let content: ReactNode;
  if (loading) content = <ThreadSkeleton />;
  else {
    content = (
      <>
        {failure && <RunsReadError message={t("run.thread.exchangeError")} {...failure} />}
        {turns.map((turn, index) => {
          const { id } = turn.message;
          const isCurrent = id === run.id;
          return (
            <ThreadPart
              key={id}
              turn={turn}
              above={turns[index - 1]}
              below={turns[index + 1]}
              alone={turns.length === 1 && !turn.gap}
              current={isCurrent ? current : undefined}
              following={
                isCurrent && !exchange.known
                  ? undefined
                  : runs.filter((each) => each.previous_response_id === id)
              }
              onChoose={choose}
            />
          );
        })}
        {next.length > 0 && (
          <div className="flex flex-col items-start gap-2">
            {next.map((run) => {
              const number = shownRunNumber(run);
              return (
                <RunLine
                  key={run.id}
                  href={threadLink(run)}
                  runNumber={number}
                  icon={ArrowDownRight}
                  label={
                    number === null ? t("run.thread.nextRun") : t("run.thread.next", { number })
                  }
                />
              );
            })}
          </div>
        )}
      </>
    );
  }

  return (
    <ThreadScroller
      runId={run.id}
      scroll={scroll}
      anchorEntryId={anchorEntryId}
      start={waits ? "question" : goes ? "end" : "head"}
      grows={goes || waits}
      hidden={hidden}
    >
      <TranscriptTextContext value={words}>
        <NestedRunHostContext value={host}>{content}</NestedRunHostContext>
      </TranscriptTextContext>
    </ThreadScroller>
  );
}
