// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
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

/** The page's side panel, as the thread follows it and opens it. Its openers are `undefined` for a run it cannot show. */
export interface JournalPanel {
  /** The run it shows. */
  runId: string;
  /** The tab it shows; `null` while it is closed. */
  tab: RunPanelTab | null;
  /** The page it shows over it, of that run. */
  page: RunPanelPage | null;
  /** Shows `run` there, and opens a page of it. */
  onOpen: (run: MessageRun) => ((page: RunPanelPage) => void) | undefined;
  /** Shows `run` the same way, and opens a tab. */
  onOpenTab: (run: MessageRun, tab: RunPanelTab) => (() => void) | undefined;
}

/**
 * The runs of `thread`, opened on its end, or on the one `selected` when others follow it.
 * Their transcripts are drawn as far as they are near the screen, and its scroll alone moves it.
 */
export function RunThread({
  thread,
  selected,
  panel,
  onVersion,
}: {
  thread: Thread;
  /** By its id: the run whose page this is. None in the chat, which has no run of its own. */
  selected?: string;
  panel: JournalPanel;
  /** Shows the branch of `run`, another version of a message; `undefined` when it cannot. */
  onVersion: (run: MessageRun) => (() => void) | undefined;
}) {
  const { t } = useTranslation("agents");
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

  const { runs, loading, failure, known, followed, turns, last } = thread;
  const opened = turns.find(({ message }) => message.id === selected)?.message ?? last;
  const { spaceId, status, answered } = opened;
  const refused = turns.find(({ message }) => withheld.includes(message.id))?.message.id;
  const host = useNestedRunHost(spaceId, undefined);

  const choose: ChooseVersion = (from, to, step) => {
    const version = runs.find(({ id }) => id === to);
    const show = version && onVersion(version);
    if (!show) return;
    scroll.hold(from, to, step);
    show();
  };

  // Where it opens is known with the runs of its exchange.
  if (loading) return <ThreadSkeleton />;

  const waits = status === "input_required" && !answered;
  // As in the chat, but for a run that others follow, or may.
  const passed = !!selected && (opened !== last || followed);

  return (
    <ThreadScroller
      runId={opened.id}
      scroll={scroll}
      itemId={null}
      start={waits ? "question" : passed ? "run" : "end"}
      follows={!selected}
      grows={waits || !isTerminalRunStatus(last.status)}
    >
      <TranscriptTextContext value={words}>
        <NestedRunHostContext value={host}>
          {failure && <RunsReadError message={t("run.thread.exchangeError")} {...failure} />}
          {turns.map((turn, index) => {
            const { message } = turn;
            const { id } = message;
            const current = id === selected;
            const pick = () => {
              if (!current) scroll.pick(id);
            };
            const openPage = panel.onOpen(message);
            const openResults = panel.onOpenTab(message, "results");
            const shown = id === panel.runId;
            const part: PartPanel = {
              href: selected && runPage(message),
              traceHref: selected && runPage(message, "trace"),
              onOpenTrace: selected ? undefined : panel.onOpenTab(message, "trace"),
              onPick: pick,
              tab: shown ? panel.tab : null,
              page: shown ? panel.page : null,
              onOpen:
                openPage &&
                ((page) => {
                  pick();
                  openPage(page);
                }),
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
                numbered={!!selected}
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
        </NestedRunHostContext>
      </TranscriptTextContext>
    </ThreadScroller>
  );
}
