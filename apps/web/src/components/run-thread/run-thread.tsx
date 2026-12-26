// SPDX-License-Identifier: Apache-2.0

import {
  useEffectEvent,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { ArrowDown, ArrowDownRight } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { TranscriptScrollContext } from "@appstrate/ui/transcript/transcript-scroll";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { Exchange, MessageRun } from "../../hooks/use-run-conversation";
import { useRunThreadLink } from "../../hooks/use-run-page-href";
import { useNestedRunHost, useTranscriptWords } from "../../hooks/use-run-transcript";
import { usePrefetchRun } from "../../hooks/use-runs";
import { conversationThread, newestOfBranch } from "../../lib/conversation-thread";
import { shownRunNumber } from "../../lib/run-title";
import type { createThreadScroll } from "../../lib/thread-scroll";
import { ThreadColumn, ThreadSkeleton } from "../loading-skeletons";
import { RunLine } from "../run-line";
import { RunsReadError } from "../runs-read-error";
import { ThreadPart, type ChooseVersion, type CurrentPart } from "./thread-part";

type ThreadScroll = ReturnType<typeof createThreadScroll>;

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
  const prefetch = usePrefetchRun();
  const words = useTranscriptWords("runs");
  const host = useNestedRunHost(run.spaceId, undefined);

  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const following = useSyncExternalStore(scroll.subscribe, scroll.isFollowing, scroll.isFollowing);
  const goes = !isTerminalRunStatus(run.status);
  const open = useEffectEvent(() =>
    scroll.open(run.id, anchorEntryId, goes || (run.status === "input_required" && !run.answered)),
  );
  useLayoutEffect(() => (element ? scroll.attach(element) : undefined), [element, scroll]);
  useLayoutEffect(() => {
    if (element) open();
  }, [element, run.id, anchorEntryId]);

  const { runs, loading, failure } = exchange;
  const turns = conversationThread(runs, run.id);
  const choose: ChooseVersion = async (to, step, held) => {
    const version = newestOfBranch(runs, to);
    const href = version && threadLink(version);
    if (!href) return;
    // Its page opens drawn, in place of this one.
    await prefetch(version.id);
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
              scroller={element}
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
    <>
      {/* What it draws comes and goes as it scrolls: a live region would announce it as new. */}
      <div
        ref={setElement}
        role="log"
        aria-live="off"
        aria-label={t("log.listLabel")}
        className={cn(
          "absolute inset-0 [scrollbar-gutter:stable_both-edges] overflow-y-auto [overflow-anchor:none]",
          hidden && "invisible",
        )}
      >
        <ThreadColumn>
          <TranscriptTextContext value={words}>
            <NestedRunHostContext value={host}>
              <TranscriptScrollContext value={{ element }}>{content}</TranscriptScrollContext>
            </NestedRunHostContext>
          </TranscriptTextContext>
        </ThreadColumn>
      </div>
      {goes && !following && !hidden && (
        <Button
          variant="secondary"
          size="sm"
          className="absolute right-3 bottom-3 shadow-md"
          onClick={() => scroll.follow(true)}
        >
          <ArrowDown />
          {t("log.jumpToLatest")}
        </Button>
      )}
    </>
  );
}
