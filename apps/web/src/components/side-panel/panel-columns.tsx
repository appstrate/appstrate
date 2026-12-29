// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { cn } from "@appstrate/ui/cn";
import { usePanelWide } from "./panel-frame";

/**
 * A list (`children`) that fills its tab, and what is read of its active line (`detail`) at its right
 * where the panel is wide. Narrower, that is a page over the list (`PanelContent`'s `besideList`).
 */
export function PanelColumns({
  label,
  detail,
  children,
}: {
  /** Names the detail for screen readers. */
  label: string;
  detail: ReactNode;
  children: ReactNode;
}) {
  const wide = usePanelWide();
  return (
    <div className="flex h-full min-w-0">
      <div
        className={cn(
          "flex min-w-0 flex-col",
          wide ? "w-2/5 max-w-120 min-w-80 shrink-0 border-r" : "flex-1",
        )}
      >
        {children}
      </div>
      {wide && (
        <section aria-label={label} className="flex min-w-0 flex-1 flex-col">
          {detail}
        </section>
      )}
    </div>
  );
}
