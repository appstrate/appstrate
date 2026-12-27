// SPDX-License-Identifier: Apache-2.0

import {
  useEffectEvent,
  useLayoutEffect,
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

/** What scrolls in a Journal's card, moved by `scroll` alone: the thread of a run, or its matching lines. */
export function ThreadScroller({
  runId,
  scroll,
  anchorEntryId,
  start,
  grows,
  hidden = false,
  children,
  ...props
}: {
  runId: string;
  scroll: ThreadScroll;
  /** The entry it is opened on. */
  anchorEntryId: string | null;
  /** Where it opens without one. */
  start: ThreadStart;
  /** Lines still come at its end, or it waits on its question: a reader who left is offered the way back. */
  grows: boolean;
  /** Something else is read in its place, which it stays under. */
  hidden?: boolean;
  children: ReactNode;
  "data-testid"?: string;
}) {
  const { t } = useTranslation("agents");
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const away = useSyncExternalStore(scroll.subscribe, scroll.isAway, scroll.isAway);
  const open = useEffectEvent(() => scroll.open(runId, anchorEntryId, start));
  useLayoutEffect(() => (element ? scroll.attach(element) : undefined), [element, scroll]);
  useLayoutEffect(() => {
    if (element) open();
  }, [element, runId, anchorEntryId, start]);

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
        {...props}
      >
        <ThreadColumn>
          <TranscriptScrollContext value={{ element }}>{children}</TranscriptScrollContext>
        </ThreadColumn>
      </div>
      {grows && away && !hidden && (
        <Button
          variant="secondary"
          size="sm"
          className="absolute right-3 bottom-3 shadow-md"
          onClick={() => (start === "question" ? scroll.toQuestion(runId) : scroll.follow(true))}
        >
          <ArrowDown />
          {t("log.jumpToLatest")}
        </Button>
      )}
    </>
  );
}
