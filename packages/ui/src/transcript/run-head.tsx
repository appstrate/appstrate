// SPDX-License-Identifier: Apache-2.0

/**
 * An activity's line whose figures go under its name where they do not fit beside it: a long
 * name's own line, and every line of a short column, so that they read alike. Short is its own
 * width, not the viewport's: a run nested in a run is short on a wide screen too.
 */

import * as React from "react";
import { cn } from "../cn.ts";
import { ACTIVITY_LINE_HEIGHT_CLASS, ActivityLead, ActivityLine } from "./activity-line.tsx";

export const RUN_HEAD_ROW_CLASS = `${ACTIVITY_LINE_HEIGHT_CLASS} flex shrink-0 items-center`;

/** What a line's rows hold: one row alone is as high as a line. */
export const RUN_HEAD_STACK_CLASS =
  "flex min-w-0 flex-wrap items-center py-2.5 desktop-pointer:py-1.5 @max-xl/run:grow";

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
        className="desktop-pointer:h-auto h-auto items-start [interpolate-size:allow-keywords]"
      >
        <ActivityLead className={ACTIVITY_LINE_HEIGHT_CLASS}>{lead}</ActivityLead>
        {children}
        {controls ? <span className={cn(RUN_HEAD_ROW_CLASS, "gap-2")}>{controls}</span> : null}
      </ActivityLine>
    </div>
  );
}
