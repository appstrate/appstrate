// SPDX-License-Identifier: Apache-2.0

import { useId, useState, type ReactNode } from "react";
import { ChevronUpIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";
import type { TreeRun } from "../hooks/use-run-tree";
import { RunDuration } from "./run-duration";

/** The runs the unfolded band lists, before the link to all of them. */
const LISTED_RUNS = 3;

/**
 * Stands at a thread's foot while runs it launched go: how many, since when, and, unfolded, the
 * first ones. `count` is its owner's own figure: `runs` are those of them it could read, and may be
 * none.
 */
export function RunningBand({
  testId,
  count,
  runs,
  words,
  onSeeAll,
  className,
  children,
}: {
  testId: string;
  count: number;
  runs: readonly TreeRun[];
  words: { running: string; seeAll: string };
  /** None where there is nothing to open. */
  onSeeAll: (() => void) | undefined;
  className?: string;
  /** The lines of the runs it lists, drawn once it is unfolded. */
  children: (listed: readonly TreeRun[]) => ReactNode;
}) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  const listId = useId();
  const since = runs.flatMap((run) => run.started_at ?? []).sort()[0];
  const listed = open ? runs.slice(0, LISTED_RUNS) : [];
  return (
    <section
      aria-label={words.running}
      data-testid={testId}
      className={cn("bg-card mx-3 overflow-hidden rounded-t-xl border border-b-0", className)}
    >
      <div className="bg-primary/5">
        <div className="desktop-pointer:min-h-8 flex min-h-11 items-center gap-2 pr-1 pl-3 text-sm">
          <Spinner className="text-primary size-3.5 shrink-0" />
          <span className="min-w-0 truncate font-medium">{words.running}</span>
          {since ? (
            <RunDuration status="running" startedAt={since} duration={null} className="shrink-0" />
          ) : null}
          {runs.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground desktop-pointer:h-6 ml-auto h-10 gap-1 px-2 text-xs"
              aria-expanded={open}
              aria-controls={listId}
              onClick={() => setOpen(!open)}
            >
              {t("agentsBand.details")}
              <ChevronUpIcon
                className={cn(
                  "duration-fast ease-surface size-3.5 transition-transform",
                  open && "rotate-180",
                )}
              />
            </Button>
          ) : null}
        </div>
        <div id={listId} hidden={listed.length === 0} className="border-t">
          {listed.length > 0 ? children(listed) : null}
          {count > LISTED_RUNS && onSeeAll ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="text-muted-foreground desktop-pointer:h-8 h-11 px-4 text-xs underline"
              onClick={onSeeAll}
            >
              {words.seeAll}
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
