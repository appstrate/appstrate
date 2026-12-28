// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";

/** Where a run starts in the thread: what names it, then its button at the end. */
export function ThreadLine({
  id,
  end,
  children,
}: {
  id?: string;
  end: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      id={id}
      className="text-muted-foreground mb-1 flex min-h-11 items-center gap-x-3 text-xs tabular-nums sm:min-h-8"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">{children}</div>
      {end}
    </div>
  );
}
