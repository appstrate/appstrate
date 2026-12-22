// SPDX-License-Identifier: Apache-2.0

/**
 * The line of a launched run and the one over several launched together: an activity's line, which
 * stacks when it is short. What identifies it (the agent's name, how many went together) then has
 * the first row, with the lead and the controls, and its figures go under it. Short is its own
 * width, not the viewport's: a run nested in a run, or a thread beside its panel, is short on a
 * wide screen too.
 */

import * as React from "react";
import { cn } from "../cn.ts";
import { ACTIVITY_LINE_HEIGHT_CLASS, ActivityLead, ActivityLine } from "./activity-line.tsx";

/** What stands on the first row, centred in a line's height whether or not a second one follows. */
export const RUN_HEAD_ROW_CLASS = `${ACTIVITY_LINE_HEIGHT_CLASS} flex shrink-0 items-center`;

/** The rows of a short line: they take its width, and one alone is as high as a line. */
export const RUN_HEAD_STACK_CLASS =
  "@max-xl/run:grow @max-xl/run:py-2.5 @max-xl/run:desktop-pointer:py-1.5";

export function RunHead({
  lead,
  controls,
  children,
}: {
  lead: React.ReactNode;
  /** After the text, on the first row. */
  controls?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="@container/run">
      <ActivityLine
        lead={null}
        className="@max-xl/run:desktop-pointer:h-auto @max-xl/run:h-auto @max-xl/run:items-start"
      >
        <ActivityLead className={ACTIVITY_LINE_HEIGHT_CLASS}>{lead}</ActivityLead>
        {children}
        {controls ? <span className={cn(RUN_HEAD_ROW_CLASS, "gap-2")}>{controls}</span> : null}
      </ActivityLine>
    </div>
  );
}
