// SPDX-License-Identifier: Apache-2.0

/** Header and titled group shared by the settings and catalogue rails: they must stay pixel-identical. */
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@appstrate/ui/cn";

/**
 * The height of a panel's top bars: the rail's header (`RailHeader`) and the content pane's band
 * line up across the two panes, at rest and stuck, whatever the band holds (a title, a back
 * button, the catalogue's chips). Fixed rather than grown from its content so a taller control
 * cannot push one bar past the other; the dialog's close control (`OverlayFrame`, 44 px at
 * `top-1.5`) sits centred in it. A border is drawn inside the height (`border-box`).
 */
export const PANEL_BAR_HEIGHT = "h-14";

export function RailHeader({ icon: Icon, title }: { icon: LucideIcon; title: string }) {
  return (
    <div
      className={cn(
        "border-sidebar-border flex shrink-0 items-center gap-2 border-b pr-1.5 pl-4 text-sm font-semibold",
        // Level with the content pane's band.
        PANEL_BAR_HEIGHT,
      )}
    >
      <Icon className="text-muted-foreground size-4" />
      {title}
    </div>
  );
}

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
