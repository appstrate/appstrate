// SPDX-License-Identifier: Apache-2.0

import { useRef, type ReactNode } from "react";
import { useFillHeight } from "../../hooks/use-fill-height";

/** The card of a run's Journal and of its Trace: it ends where the page does, and scrolls inside itself. */
export function ThreadCard({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const height = useFillHeight(ref);
  return (
    <div
      ref={ref}
      className="flex min-w-0 flex-col overflow-hidden rounded-lg border"
      style={{ height }}
    >
      {children}
    </div>
  );
}
