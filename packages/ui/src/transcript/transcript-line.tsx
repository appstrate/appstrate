// SPDX-License-Identifier: Apache-2.0

import type { MouseEvent, ReactNode } from "react";
import { cn } from "../cn.ts";
import { handOver } from "../row-click.ts";

/**
 * The room of one line of a transcript, by its item's id. Where the line opens elsewhere (`onOpen`)
 * it is pressed anywhere: its text can still be selected, and a control in it keeps its own click.
 * `children` hold the button that opens it from the keyboard.
 */
export function TranscriptLine({
  id,
  current,
  onOpen,
  children,
}: {
  id: string;
  /** A link names it, or it is the last one read. */
  current: boolean;
  onOpen?: (() => void) | undefined;
  children: ReactNode;
}) {
  const press = (event: MouseEvent<HTMLDivElement>) => {
    // A line of the run it holds is no part of it.
    if ((event.target as Element).closest("[data-item-id]") !== event.currentTarget) return;
    if (window.getSelection()?.isCollapsed === false) return;
    handOver(event, onOpen!);
  };
  return (
    <div
      data-item-id={id}
      aria-current={current || undefined}
      tabIndex={current ? -1 : undefined}
      onClick={onOpen && press}
      className={cn(
        "aria-[current]:bg-accent/60 relative flow-root min-w-0 rounded-md outline-none aria-[current]:-mx-1.5 aria-[current]:px-1.5",
        onOpen &&
          "has-[.sr-only:focus-visible]:ring-ring not-aria-[current]:not-has-[[data-item-id]]:hover:bg-muted/50 -mx-1.5 cursor-pointer px-1.5 has-[.sr-only:focus-visible]:ring-2",
      )}
    >
      {children}
    </div>
  );
}
