// SPDX-License-Identifier: Apache-2.0

/**
 * The runs one assistant message launched ({@link RunsBlock}): several stand in one frame, under a
 * line counting them; a lone run has neither.
 */

import * as React from "react";
import { GitBranchIcon } from "lucide-react";
import { cn } from "../cn.ts";
import { FailedGlyph } from "./activity-line.tsx";
import { NestedRunHostContext } from "./nested-run-host.ts";
import { runsProgress } from "./run-call.ts";
import { RUN_HEAD_STACK_CLASS, RunHead } from "./run-head.tsx";
import type { RunsBlock } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

export function RunsTogether({ block, children }: { block: RunsBlock; children: React.ReactNode }) {
  const titleId = React.useId();
  const together = block.items.length > 1;
  return (
    <div
      {...(together
        ? {
            role: "group",
            "aria-labelledby": titleId,
            className: "my-2 rounded-lg border px-3 py-1",
          }
        : {})}
    >
      {together ? <RunsHeader block={block} titleId={titleId} /> : null}
      {children}
    </div>
  );
}

function RunsHeader({ block, titleId }: { block: RunsBlock; titleId: string }) {
  const { t, runsAs } = useTranscriptText();
  const host = React.useContext(NestedRunHostContext);
  const total = block.items.length;
  const { finished, waiting, failed } = runsProgress(block.items, host?.runs);
  const figures = [
    waiting === 0 && finished !== null
      ? t("transcript.runs.finished", { count: finished, total })
      : null,
    waiting > 0 && finished ? t("transcript.runs.over", { count: finished }) : null,
    waiting > 0 ? t("transcript.runs.waiting", { count: waiting }) : null,
  ].filter((figure) => figure !== null);
  return (
    <RunHead lead={<GitBranchIcon aria-hidden />}>
      <span className={cn(RUN_HEAD_STACK_CLASS, "grow gap-x-2")}>
        <span id={titleId} className="text-foreground min-w-0 grow truncate font-medium">
          {t(runsAs === "runs" ? "transcript.runs.togetherAsRuns" : "transcript.runs.together", {
            count: total,
          })}
        </span>
        <span className="flex max-w-full shrink-0 flex-wrap items-center gap-x-2 text-xs">
          {figures.length > 0 ? <span>{figures.join(" · ")}</span> : null}
          {failed > 0 ? (
            <span className="text-destructive inline-flex items-center gap-1">
              <FailedGlyph />
              {t("transcript.run.failures", { count: failed })}
            </span>
          ) : null}
        </span>
      </span>
    </RunHead>
  );
}
