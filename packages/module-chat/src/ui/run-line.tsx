// SPDX-License-Identifier: Apache-2.0

/**
 * A run on two lines, as the context panel's Agents tab draws it (the thread draws a run as its
 * nested transcript, `NestedRunBlock`). Presentational: everything comes by props, so it reads no chat
 * host and no assistant-ui state. The lead is the agent's 32px tile; line 1 the name, then what
 * follows it on the right; line 2 what the run says, which wraps rather than cut a figure short.
 */

import * as React from "react";
import { cn } from "@appstrate/ui/cn";

export type RunLineProps = Omit<React.HTMLAttributes<HTMLDivElement>, "children"> & {
  /** The agent's tile, drawn in a 32px slot. */
  tile: React.ReactNode;
  name: React.ReactNode;
  /** What follows the name on the right (a space, a status), each `shrink-0`. */
  trailing?: React.ReactNode;
  /** Line 2, muted. */
  sub: React.ReactNode;
};

export function RunLine({ tile, name, trailing, sub, className, ...root }: RunLineProps) {
  return (
    <div {...root} className={cn("flex min-w-0 items-center gap-3", className)}>
      <span className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg">
        {tile}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex h-5 min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-sm font-medium">{name}</span>
          {trailing ? (
            <span className="ml-auto flex shrink-0 items-center gap-2">{trailing}</span>
          ) : null}
        </div>
        <div className="text-muted-foreground min-h-4 min-w-0 text-xs leading-4">{sub}</div>
      </div>
    </div>
  );
}
