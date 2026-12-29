// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { cn } from "@appstrate/ui/cn";
import { TargetArrow, TargetLink, type ActionTarget } from "./action-target";

const VALUE_CLASS = {
  md: "mt-1 text-xl font-semibold tabular-nums",
  sm: "mt-1 truncate text-sm",
  text: "mt-1 text-sm break-words",
  tile: "mt-auto text-base font-semibold tabular-nums",
};

/**
 * One figure of a summary strip: a label over its value, inside a `<dl>`.
 * With a target the whole tile leads there, arrow included.
 * `size="sm"` is for a value that is a line or a date rather than a count, `"text"` for one read
 * whole, over as many lines as it takes, `"tile"` for a figure in a frame of its own, without the
 * arrow.
 */
export function OperationalStat({
  label,
  value,
  size = "md",
  className,
  target,
}: {
  label: ReactNode;
  value: ReactNode;
  size?: keyof typeof VALUE_CLASS;
  className?: string;
  target?: ActionTarget;
}) {
  const content = (
    <>
      <dt className="text-muted-foreground w-full text-xs font-medium">{label}</dt>
      <dd className={cn("w-full", VALUE_CLASS[size])}>{value}</dd>
    </>
  );
  const tile = size === "tile";
  const box = cn(
    "flex size-full flex-col",
    tile ? "rounded-lg border px-3 py-2" : "min-h-20 justify-center px-4 py-4",
  );

  return (
    <div className={cn("min-w-0", className)}>
      {target ? (
        <TargetLink
          target={target}
          className={cn(
            box,
            "group hover:bg-muted/50 focus-visible:ring-ring relative text-left transition-colors outline-none focus-visible:ring-2",
            !tile && "pr-10 focus-visible:ring-inset",
          )}
        >
          {content}
          {!tile && (
            <TargetArrow className="text-muted-foreground/45 absolute top-1/2 right-4 size-4 -translate-y-1/2 opacity-70 group-hover:opacity-100 group-focus-visible:opacity-100" />
          )}
        </TargetLink>
      ) : (
        <div className={box}>{content}</div>
      )}
    </div>
  );
}
