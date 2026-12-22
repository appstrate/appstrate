// SPDX-License-Identifier: Apache-2.0

/**
 * The runs one assistant message launched ({@link RunsBlock}): several stand in one frame, under a
 * line saying how many went together and, once each is known, how many are over, off the same facts
 * as their own lines.
 * A lone run is its line alone, in the same place of the tree: the message launching another as it
 * streams adds the header above a run already drawn, and remounts nothing.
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

export function RunsTogether({
  block,
  children,
}: {
  block: RunsBlock;
  /** The runs' lines, keyed by run. */
  children: React.ReactNode;
}) {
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
  const { finished, failed } = runsProgress(block.items, host?.runs);
  return (
    <RunHead lead={<GitBranchIcon aria-hidden />}>
      {/* The title grows: the counts end the line, and start under it once they do not fit. */}
      <span
        className={cn(
          "flex min-w-0 grow items-center gap-x-2 @max-xl/run:flex-wrap",
          RUN_HEAD_STACK_CLASS,
        )}
      >
        <span id={titleId} className="text-foreground min-w-0 grow truncate font-medium">
          {t(runsAs === "runs" ? "transcript.runs.togetherAsRuns" : "transcript.runs.together", {
            count: total,
          })}
        </span>
        <span className="flex shrink-0 items-center gap-2 text-xs">
          {finished === null ? null : (
            <span>{t("transcript.runs.finished", { count: finished, total })}</span>
          )}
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
