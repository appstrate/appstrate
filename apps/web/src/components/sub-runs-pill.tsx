// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { GitBranch } from "lucide-react";
import type { SubRunsSummary } from "@appstrate/shared-types";
import { describeSubRuns, type SubRunsNoun } from "../lib/sub-runs";

/** How many runs a run has below it, and how many of them failed or still go; nothing without any. */
export function SubRunsPill({
  subRuns,
  noun,
}: {
  subRuns: SubRunsSummary | null | undefined;
  noun?: SubRunsNoun;
}) {
  const { t } = useTranslation("agents");
  if (subRuns == null) return null;
  const { failed, active, sentence } = describeSubRuns(subRuns, t, noun);
  return (
    <span className="border-border text-muted-foreground inline-flex h-5 max-w-full shrink-0 items-center gap-1 rounded-full border px-1.5 text-xs font-medium tabular-nums">
      <GitBranch size={12} className="shrink-0" aria-hidden />
      <span className="truncate" aria-hidden>
        {subRuns.total}
        {failed && <span className="text-destructive">{` · ${failed}`}</span>}
        {active && <span className="text-primary">{` · ${active}`}</span>}
      </span>
      <span className="sr-only">{sentence}</span>
    </span>
  );
}
