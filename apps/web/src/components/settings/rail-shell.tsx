// SPDX-License-Identifier: Apache-2.0

/** The titled group of the rail shells' rails and of the phone's list of sections. */
import type { ReactNode } from "react";
import { cn } from "@appstrate/ui/cn";

/**
 * The rail of the Account and Organization shells, beside the page from `md` up; below it the rail
 * is a page (the list of sections). As wide as the Work sidebar: both read `--sidebar-width`, which
 * the shell sets from the one stored width (`sidebarWidthStyle`). The frame never scrolls (its
 * column does): it is the resize handle's containing block.
 */
export const RAIL_CLASS =
  "bg-sidebar border-sidebar-border relative hidden w-(--sidebar-width) shrink-0 flex-col border-r md:flex";

/**
 * The rail's top row: the header's height (`h-header`), its rule drawn inside the height as the
 * header's inset shadow is, so the rail's top row and the header's first row are one band.
 */
export const RAIL_TOP_ROW_CLASS =
  "h-header flex shrink-0 items-center gap-2 px-2 shadow-[inset_0_-1px_0_0_var(--color-sidebar-border)]";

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
