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
import type { Exchange } from "../../hooks/use-run-conversation";
import { useRunThreadLink } from "../../hooks/use-run-page-href";
import { useNestedRunHost, useTranscriptWords } from "../../hooks/use-run-transcript";
import { conversationThread } from "../../lib/conversation-thread";
import type { ThreadScroll } from "../../lib/thread-scroll";
import { ThreadSkeleton } from "../loading-skeletons";
import { RunsReadError } from "../runs-read-error";
import { ThreadPart, type ChooseVersion, type CurrentPart } from "./thread-part";
import { ThreadScroller } from "./thread-scroller";

/**
 * The exchange `run` is in: it alone as the thread opens, then the runs it continues above it and
 * those that continue it under it, as they are asked for. Its transcripts are drawn as far as they are
 * near the screen, and `scroll` alone moves it.
 */
export function RunThread({
  run,
  exchange,
  current,
  anchorEntryId,
  scroll,
  hidden,
}: {
  run: EnrichedRun;
  exchange: Exchange;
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

  const { runs, loading, failure } = exchange;
  // What it continues is missing from a list that was read, never for want of one.
  const turns = exchange.known
    ? conversationThread(runs, run.id)
    : [{ message: run, gap: null, choices: [run] }];

  // The runs the reader was shown here: what stands between two of them is drawn.
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set([run.id]));
  const held = seen.has(run.id) ? seen : new Set([...seen, run.id]);
  if (held !== seen) setSeen(held);
  const isHeld = turns.map(({ message }) => held.has(message.id));
  const first = isHeld.indexOf(true);
  const end = isHeld.lastIndexOf(true) + 1;
  const drawn = turns.slice(first, end);

  const more = (side: "previous" | "next") => {
    const [hidden, under, Icon, label] =
      side === "previous"
        ? ([turns.slice(0, first), turns[first], ChevronUp, "run.thread.previous"] as const)
        : ([turns.slice(end), turns[end], ChevronDown, "run.thread.next"] as const);
    if (!under || hidden.length === 0) return null;
    const show = () =>
      scroll.extend(under.message.id, () =>
        flushSync(() => setSeen(new Set([...held, ...hidden.map(({ message }) => message.id)]))),
      );
    return (
      <Button variant="outline" size="sm" className="self-center max-sm:h-10" onClick={show}>
        <Icon />
        {t(label, { count: hidden.length })}
      </Button>
    );
  };
  const choose: ChooseVersion = (from, to, step) => {
    const version = runs.find(({ id }) => id === to);
    const href = version && threadLink(version);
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
          const { id } = turn.message;
          return (
            <ThreadPart
              key={id}
              turn={turn}
              answers={!turn.gap && turns[first + index - 1]?.message.status === "input_required"}
              first={index === 0}
              current={id === run.id ? current : undefined}
              following={
                exchange.known ? runs.filter((each) => each.previous_response_id === id) : undefined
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
      anchorEntryId={anchorEntryId}
      start={waits ? "question" : goes ? "end" : opensThread ? "top" : "head"}
      grows={waits || !isTerminalRunStatus(drawn[drawn.length - 1]!.message.status)}
      hidden={hidden}
    >
      <TranscriptTextContext value={words}>
        <NestedRunHostContext value={host}>{content}</NestedRunHostContext>
      </TranscriptTextContext>
    </ThreadScroller>
  );
}
