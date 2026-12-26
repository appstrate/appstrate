// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import type { describeRunCounts, RunCounts } from "../lib/sub-runs";

/**
 * A pill beside a name draws figures for words where its container is too narrow for both. The total
 * of a `short` one is always a figure, so its counts are words sooner than a `long` one's, whose total
 * takes words too. `second` sits beside a `long` one: its counts are the first left out, the last in
 * words.
 */
const COUNTS_IN = {
  short: { figure: "@xs:hidden", words: "hidden @xs:inline" },
  long: { figure: "@sm:hidden", words: "hidden @sm:inline" },
  second: { figure: "hidden @xs:inline @lg:hidden", words: "hidden @lg:inline" },
};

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
