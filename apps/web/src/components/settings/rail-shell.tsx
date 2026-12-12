// SPDX-License-Identifier: Apache-2.0

/** The titled group of the frames' rails and of the phone's list of sections. */
import type { ReactNode } from "react";
import { cn } from "@appstrate/ui/cn";

/**
 * The height of a frame's top bars: the rail's header and the page's phone bar line up whatever
 * they hold (a way back, a title). Fixed rather than grown from its content so a taller control
 * cannot push one bar past the other; a border is drawn inside the height (`border-box`).
 */
export const FRAME_BAR_HEIGHT = "h-14";

/** The rail of a full-page frame, beside the page from `md` up; below it the rail is a page (the list of sections). */
export const FRAME_RAIL_CLASS =
  "bg-sidebar border-sidebar-border hidden w-56 shrink-0 flex-col overflow-y-auto border-r md:flex";

/** A settings page's column: a form reads badly at the width of a table, a table badly at a form's. */
export const SETTINGS_PAGE_WIDTH = "mx-auto w-full max-w-5xl";

export function RailGroup({
  title,
  separated = false,
  children,
  ...rest
}: {
  title: string;
  /** A rule above: a second group is a change of scope, not a continuation. */
  separated?: boolean;
  children: ReactNode;
} & Record<`data-${string}`, string | undefined>) {
  return (
    <section className={cn("px-3 py-3", separated && "border-t-sidebar-border border-t")} {...rest}>
      <div
        // Same as the main navigation's group label (shadcn `SidebarGroupLabel`).
        className="text-sidebar-foreground/70 mb-0.5 flex h-8 items-center px-2 text-xs font-medium"
      >
        {title}
      </div>
      {children}
    </section>
  );
}
