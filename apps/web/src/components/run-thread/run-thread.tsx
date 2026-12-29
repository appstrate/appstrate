// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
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
  /** The page it shows over it, of the run selected. */
  page: RunPanelPage | null;
  /** Selects `run`, when another is, and opens `page`, which is of it. */
  onOpen: (run: MessageRun, page: RunPanelPage) => void;
  /** Selects `run` the same way, and opens a tab; `undefined` when it has no page. */
  onOpenTab: (run: MessageRun, tab: RunPanelTab) => (() => void) | undefined;
}

/**
 * The runs of `thread`, opened on the one `selected`. Their transcripts are drawn as far as they are
 * near the screen, and its scroll alone moves it.
 */
export function RunThread({
  thread,
  selected,
  panel,
}: {
  thread: Thread;
  /** By its id. */
  selected: string;
  panel: JournalPanel;
}) {
  const { t } = useTranslation("agents");
  const navigate = useNavigate();
  const runPage = useRunPageLink();
  const words = useTranscriptWords("runs");
  const [scroll] = useState(createThreadScroll);

  // The runs read so far whose words the reader's role does not show: the first one says it for all.
  const [withheld, setWithheld] = useState<readonly string[]>([]);
  const onWithheld = useCallback(
    (runId: string, is: boolean) =>
      setWithheld((held) => {
        if (held.includes(runId) === is) return held;
        return is ? [...held, runId] : held.filter((id) => id !== runId);
      }),
    [],
  );

  const { runs, loading, failure, known, turns, last, single } = thread;
  const { spaceId, status, answered } = turns.find(
    ({ message }) => message.id === selected,
  )!.message;
  const refused = turns.find(({ message }) => withheld.includes(message.id))?.message.id;
  const host = useNestedRunHost(spaceId, undefined);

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
        {turns.map((turn, index) => {
          const { message } = turn;
          const { id } = message;
          const current = id === selected;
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
              answers={!turn.gap && turns[index - 1]?.message.status === "input_required"}
              first={index === 0}
              current={current}
              single={single}
              panel={part}
              last={message === last}
              saysRefusal={id === refused}
              onWithheld={onWithheld}
              following={
                known ? runs.filter((each) => each.previous_response_id === id) : undefined
              }
              onChoose={choose}
            />
          );
        })}
      </>
    );
  }

  const waits = status === "input_required" && !answered;
  const goes = !isTerminalRunStatus(status);

  return (
    <ThreadScroller
      runId={selected}
      scroll={scroll}
      itemId={null}
      start={waits ? "question" : goes ? "end" : "run"}
      grows={waits || !isTerminalRunStatus(last.status)}
    >
      <TranscriptTextContext value={words}>
        <NestedRunHostContext value={host}>{content}</NestedRunHostContext>
      </TranscriptTextContext>
    </ThreadScroller>
  );
}
