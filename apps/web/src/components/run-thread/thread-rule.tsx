// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from "react";
import { cn } from "@appstrate/ui/cn";

/** A rule across the thread, with what it says in its middle. */
export function ThreadRule({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <div
      {...props}
      className={cn(
        "text-muted-foreground before:bg-border after:bg-border flex items-center gap-3 text-xs before:h-px before:min-w-4 before:flex-1 after:h-px after:min-w-4 after:flex-1",
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 text-center">
        {children}
      </div>
    </div>
  );
}
