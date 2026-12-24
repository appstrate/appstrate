// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import type { describeRunCounts, RunCounts } from "../lib/sub-runs";

/**
 * When a pill beside a name gives its words up for figures, by the width of its container: the name
 * keeps its room. `short`: the total is a figure. `long`: it is words, whose counts need more room.
 * `second`: beside a `long` one, its counts are left out where the container is narrowest.
 */
const COUNTS_IN = {
  short: { figure: "@xs:hidden", words: "hidden @xs:inline" },
  long: { figure: "@lg:hidden", words: "hidden @lg:inline" },
  second: { figure: "hidden @xs:inline @lg:hidden", words: "hidden @lg:inline" },
};

/** How many runs a run stands for or has below it, and how many of them failed or still go. */
export function RunCountPill({
  icon: Icon,
  counts,
  words,
  total,
  beside,
}: {
  icon: LucideIcon;
  counts: RunCounts;
  words: ReturnType<typeof describeRunCounts>;
  /** Their number in words, where the figure is not enough. */
  total?: string;
  /** It sits beside a name; otherwise every word is drawn. */
  beside?: keyof typeof COUNTS_IN;
}) {
  const part = (figure: ReactNode, wide: string, shown = beside && COUNTS_IN[beside]) =>
    shown ? (
      <>
        <span className={shown.figure}>{figure}</span>
        <span className={shown.words}>{wide}</span>
      </>
    ) : (
      wide
    );
  return (
    <span className="border-border text-muted-foreground inline-flex h-5 max-w-full shrink-0 items-center gap-1 rounded-full border px-1.5 text-xs font-medium tabular-nums">
      <Icon size={12} className="shrink-0" aria-hidden />
      <span className="truncate" aria-hidden>
        {total ? part(counts.total, total, beside && COUNTS_IN.short) : counts.total}
        {words.failed && (
          <span className="text-destructive">
            {part(` · ${counts.failed}`, ` · ${words.failed}`)}
          </span>
        )}
        {words.active && (
          <span className="text-primary">{part(` · ${counts.active}`, ` · ${words.active}`)}</span>
        )}
      </span>
      <span className="sr-only">{words.sentence}</span>
    </span>
  );
}
