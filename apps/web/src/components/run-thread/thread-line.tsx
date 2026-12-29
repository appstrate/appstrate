// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";

/** Where a run starts in the thread: what names it. */
export function ThreadLine({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <div
      id={id}
      className="text-muted-foreground mb-1 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums"
    >
      {children}
    </div>
  );
}
