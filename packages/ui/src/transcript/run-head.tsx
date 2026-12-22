// SPDX-License-Identifier: Apache-2.0

/**
 * An activity's line whose figures go under its name when it is short. Short is its own width, not
 * the viewport's: a run nested in a run is short on a wide screen too.
 */

import * as React from "react";
import { cn } from "../cn.ts";
import { ACTIVITY_LINE_HEIGHT_CLASS, ActivityLead, ActivityLine } from "./activity-line.tsx";

export const RUN_HEAD_ROW_CLASS = `${ACTIVITY_LINE_HEIGHT_CLASS} flex shrink-0 items-center`;

/** The rows of a short line: one alone is as high as a line. */
export const RUN_HEAD_STACK_CLASS =
  "@max-xl/run:grow @max-xl/run:py-2.5 @max-xl/run:desktop-pointer:py-1.5";

export function RunHead({
  lead,
  controls,
  children,
}: {
  lead: React.ReactNode;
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
