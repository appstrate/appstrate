// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { GitBranch, X } from "lucide-react";
import type { SubRunsSummary } from "@appstrate/shared-types";
import { describeSubRuns } from "../lib/sub-runs";

/**
 * How many runs a run has below it, and how many of them failed or still go; nothing without any.
 * `inPanel`: a conversation's panel calls them sub-agents and has no room for words beside a name. A
 * cross counts the failures there, and its head and the line's glyph say what still goes.
 */
export function SubRunsPill({
  subRuns,
  inPanel = false,
}: {
  subRuns: SubRunsSummary | null;
  inPanel?: boolean;
}) {
  const { t } = useTranslation("agents");
  if (!subRuns) return null;
  const { failed, active, sentence } = describeSubRuns(
    subRuns,
    t,
    inPanel ? "chat:transcript.run.subAgents" : undefined,
  );
  return (
    <span className="border-border text-muted-foreground inline-flex h-5 max-w-full shrink-0 items-center gap-1 rounded-full border px-1.5 text-xs font-medium tabular-nums">
      <GitBranch size={12} className="shrink-0" aria-hidden />
      {inPanel ? (
        <span className="flex items-center gap-1" aria-hidden>
          {subRuns.total}
          {failed && (
            <span className="text-destructive flex items-center">
              <X size={12} />
              {subRuns.failed}
            </span>
          )}
        </span>
      ) : (
        <span className="truncate" aria-hidden>
          {subRuns.total}
          {failed && <span className="text-destructive">{` · ${failed}`}</span>}
          {active && <span className="text-primary">{` · ${active}`}</span>}
        </span>
      )}
      <span className="sr-only">{sentence}</span>
    </span>
  );
}
