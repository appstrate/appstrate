// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { GitBranch } from "lucide-react";
import type { SubRunsSummary } from "@appstrate/shared-types";
import { describeSubRuns } from "../lib/sub-runs";

/** How many runs a run has below it, and how many of them failed or still go; nothing without any. */
export function SubRunsPill({
  subRuns,
  compact = false,
}: {
  subRuns: SubRunsSummary | null;
  /** The figures alone until its container reaches 20rem, so that the name beside it keeps its room. */
  compact?: boolean;
}) {
  const { t } = useTranslation("agents");
  if (!subRuns) return null;
  const { failed, active, sentence } = describeSubRuns(subRuns, t);
  const part = (figure: number, words: string) =>
    compact ? (
      <>
        <span className="@xs:hidden">{` · ${figure}`}</span>
        <span className="hidden @xs:inline">{` · ${words}`}</span>
      </>
    ) : (
      ` · ${words}`
    );
  return (
    <span className="border-border text-muted-foreground inline-flex h-5 max-w-full shrink-0 items-center gap-1 rounded-full border px-1.5 text-xs font-medium tabular-nums">
      <GitBranch size={12} className="shrink-0" aria-hidden />
      <span className="truncate" aria-hidden>
        {subRuns.total}
        {failed && <span className="text-destructive">{part(subRuns.failed, failed)}</span>}
        {active && <span className="text-primary">{part(subRuns.active, active)}</span>}
      </span>
      <span className="sr-only">{sentence}</span>
    </span>
  );
}
