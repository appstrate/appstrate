// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { MessageRun } from "../../hooks/use-run-conversation";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import { useNestedRunHost, useTranscriptWords } from "../../hooks/use-run-transcript";
import type { RunPanelPage, RunPanelTab } from "../../lib/run-panel";
import { createThreadScroll } from "../../lib/thread-scroll";
import { ThreadSkeleton } from "../loading-skeletons";
import { RunsReadError } from "../runs-read-error";
import { ThreadPart, type ChooseVersion, type PartPanel } from "./thread-part";
import { ThreadScroller } from "./thread-scroller";
import type { Thread } from "./use-thread";

/** The page's side panel, as its Journal follows it and opens it. */
export interface JournalPanel {
  /** The tab it shows; `null` while it is closed. */
  tab: RunPanelTab | null;
  /** The page it shows over it, of the page's run. */
  page: RunPanelPage | null;
  /** Selects `run`, when it is another than the page's, and opens `page`, which is of it. */
  onOpen: (run: MessageRun, page: RunPanelPage) => void;
  /** Selects `run` the same way, and opens a tab; `undefined` when it has no page. */
  onOpenTab: (run: MessageRun, tab: RunPanelTab) => (() => void) | undefined;
}

/**
 * The runs of `thread` that are drawn, and the way to those on each side. Its transcripts are drawn as
 * far as they are near the screen, and its scroll alone moves it.
 */
export function RunThread({
  run,
  thread,
  panel,
}: {
  run: EnrichedRun;
  thread: Thread;
  panel: JournalPanel;
}) {
  const { t } = useTranslation("agents");
  const navigate = useNavigate();
  const runPage = useRunPageLink();
  const words = useTranscriptWords("runs");
  const host = useNestedRunHost(run.spaceId, undefined);
  const [scroll] = useState(createThreadScroll);

  const { runs, loading, failure, known, turns, single, start, end, show } = thread;
  const drawn = turns.slice(start, end);

  const more = (side: "previous" | "next") => {
    const [hidden, under, Icon, label] =
      side === "previous"
        ? ([turns.slice(0, start), turns[start], ChevronUp, "run.thread.previous"] as const)
        : ([turns.slice(end), turns[end], ChevronDown, "run.thread.next"] as const);
    if (!under || hidden.length === 0) return null;
    return (
      <Button
        variant="outline"
        size="sm"
        className="self-center max-sm:h-10"
        onClick={() => scroll.extend(under.message.id, () => flushSync(() => show(hidden)))}
      >
        <Icon />
        {t(label, { count: hidden.length })}
      </Button>
    );
  };
  const choose: ChooseVersion = (from, to, step) => {
    const version = runs.find(({ id }) => id === to);
    const href = version && runPage(version);
    if (!href) return;
    scroll.hold(from, to, step);
    void navigate(href, { replace: true });
  };

  let content: ReactNode;
  if (loading) content = <ThreadSkeleton />;
  else {
    content = (
      <>
        {failure && <RunsReadError message={t("run.thread.exchangeError")} {...failure} />}
        {more("previous")}
        {drawn.map((turn, index) => {
          const { message } = turn;
          const { id } = message;
          const current = id === run.id;
          const href = runPage(message);
          const pick = () => {
            if (!current) scroll.pick(id);
          };
          const openResults = panel.onOpenTab(message, "results");
          const part: PartPanel = {
            href,
            traceHref: runPage(message, "trace"),
            onPick: pick,
            tab: current ? panel.tab : null,
            page: current ? panel.page : null,
            onOpen:
              current || href
                ? (page) => {
                    pick();
                    panel.onOpen(message, page);
                  }
                : undefined,
            onOpenResults:
              openResults &&
              (() => {
                pick();
                openResults();
              }),
          };
          return (
            <ThreadPart
              key={id}
              turn={turn}
              answers={!turn.gap && turns[start + index - 1]?.message.status === "input_required"}
              first={index === 0}
              current={current}
              single={single}
              alone={drawn.length === 1}
              panel={part}
              last={turn === turns[turns.length - 1]}
              following={
                known ? runs.filter((each) => each.previous_response_id === id) : undefined
              }
              onChoose={choose}
            />
          );
        })}
        {more("next")}
      </>
    );
  }

  const waits = run.status === "input_required" && !run.answered;
  const goes = !isTerminalRunStatus(run.status);
  const opensThread = drawn[0]!.message.id === run.id;

  return (
    <ThreadScroller
      runId={run.id}
      scroll={scroll}
      itemId={null}
      start={waits ? "question" : goes ? "end" : opensThread ? "top" : "head"}
      grows={waits || !isTerminalRunStatus(drawn[drawn.length - 1]!.message.status)}
    >
      <TranscriptTextContext value={words}>
        <NestedRunHostContext value={host}>{content}</NestedRunHostContext>
      </TranscriptTextContext>
    </ThreadScroller>
  );
}
