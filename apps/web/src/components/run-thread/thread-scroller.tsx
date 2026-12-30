// SPDX-License-Identifier: Apache-2.0

import {
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { TranscriptScrollContext } from "@appstrate/ui/transcript/transcript-scroll";
import type { ThreadScroll, ThreadStart } from "../../lib/thread-scroll";
import { ThreadColumn } from "../loading-skeletons";
import { PANEL_TEXT_CLASS } from "../side-panel/panel-page";

/** What scrolls in a run's Journal or Trace, moved by `scroll` alone. */
export function ThreadScroller({
  runId,
  scroll,
  itemId,
  start,
  grows,
  follows,
  inPanel = false,
  children,
}: {
  runId: string;
  scroll: ThreadScroll;
  /** The line it is opened on (`data-item-id`). */
  itemId: string | null;
  /** Where it opens without one. */
  start: ThreadStart;
  /** Lines still come at its end, or it waits on its question: a reader who left is offered the way back. */
  grows: boolean;
  /** `runId` is whichever run the thread ends on: another one takes its place where the reader stands. */
  follows?: boolean;
  /** On the left edge of a side panel, not in the column of a thread. */
  inPanel?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const away = useSyncExternalStore(scroll.subscribe, scroll.isAway, scroll.isAway);
  const open = useEffectEvent(() => scroll.open(runId, itemId, start, follows));
  useLayoutEffect(() => (element ? scroll.attach(element) : undefined), [element, scroll]);
  useLayoutEffect(() => {
    if (element) open();
  }, [element, runId, itemId, start]);

  const scroller = useMemo(() => ({ element }), [element]);
  const content = <TranscriptScrollContext value={scroller}>{children}</TranscriptScrollContext>;
  return (
    <div className="relative min-h-0 flex-1">
      {/* What it draws comes and goes as it scrolls: a live region would announce it as new. */}
      <div
        ref={setElement}
        role="log"
        aria-live="off"
        aria-label={t("log.listLabel")}
        className={cn(
          "absolute inset-0 overflow-x-hidden overflow-y-auto [overflow-anchor:none]",
          !inPanel && "scroll-pb-14 [scrollbar-gutter:stable_both-edges]",
        )}
      >
        {inPanel ? (
          <div className={cn(PANEL_TEXT_CLASS, "px-4 pb-4")}>{content}</div>
        ) : (
          <ThreadColumn>{content}</ThreadColumn>
        )}
      </div>
      {grows && away && (
        <Button
          variant="secondary"
          size="sm"
          className={cn("absolute right-3 shadow-md", inPanel ? "bottom-3" : "bottom-14")}
          onClick={() => (start === "question" ? scroll.toQuestion(runId) : scroll.follow(true))}
        >
          <ArrowDown />
          {t("log.jumpToLatest")}
        </Button>
      )}
    </div>
  );
}
