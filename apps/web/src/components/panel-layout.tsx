// SPDX-License-Identifier: Apache-2.0

/**
 * The two panes of a panel overlay: a rail of sections on the left, content on
 * the right.
 *
 * The layout for surfaces that are EXCURSIONS rather than destinations — you go
 * in, change or pick one thing, and come back to where you were. Settings and
 * library browsing are both that. A route navigation would throw away the
 * screen underneath (its scroll, its filters, the page you were reading);
 * floating over it keeps them. The dialog itself is `OverlayFrame`'s, mounted
 * once above whatever these panes (or their skeleton) are.
 *
 * Both panes scroll on their own and the dialog itself never does. That is the
 * whole rule: nested scrolling is what makes these surfaces confusing, not
 * scrolling as such.
 */
import { useCallback, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { cn } from "@appstrate/ui/cn";
import { ScrollArea } from "@appstrate/ui/components/scroll-area";
import { ErrorBoundary } from "./error-boundary";
import { ViewAsBanner } from "./view-as-banner";

/**
 * The height of a panel's top bars: the rail's header (`RailHeader`) and the content pane's band
 * line up across the two panes, at rest and stuck, whatever the band holds (a title, a back
 * button, the catalogue's chips). Fixed rather than grown from its content so a taller control
 * cannot push one bar past the other; the dialog's close control (`OverlayFrame`, 44 px at
 * `top-1.5`) sits centred in it. A border is drawn inside the height (`border-box`).
 */
export const PANEL_BAR_HEIGHT = "h-14";

interface PanelLayoutProps {
  /**
   * The sections, beside the page from `md` up. Below `md` two panes do not
   * fit and the rail is not drawn: each panel moves between its sections the
   * way its size calls for, from its band (the catalogue's kinds as chips) or
   * through pages of its own (settings' list of sections).
   */
  rail: ReactNode;
  /**
   * A band at the top of the content pane that STAYS while the pane scrolls.
   *
   * The dialog's close control floats over that pane, so without an opaque
   * band the content slides under it and the cross lands on whatever text
   * happens to be passing. At rest the band is invisible — the pane starts
   * with its own heading, and a second one plus a rule would be chrome nobody
   * asked for. It takes its background, its rule and, through `stuck`,
   * whatever names the page, only once the pane has scrolled.
   */
  contentHeader: (stuck: boolean) => ReactNode;
  children: ReactNode;
}

export function PanelLayout({ rail, contentHeader, children }: PanelLayoutProps) {
  const { pathname } = useLocation();
  const [stuck, setStuck] = useState(false);
  const attach = useCallback((viewport: HTMLDivElement | null) => {
    if (viewport) setStuck(viewport.scrollTop > 4);
  }, []);
  const content = (
    <div className="w-full max-w-full min-w-0 p-6 pt-0" style={{ contain: "inline-size" }}>
      {/* Sticky, and inset the way the pane is: `-mx-6` cancels the pane's
          padding so the band spans its full width, `pr-14` keeps the close
          control's corner free. */}
      <div
        className={cn(
          // Room under the band: the page below it starts with a title,
          // and a heading pinned to a bar reads as a label of that bar.
          "duration-fast sticky top-0 z-20 -mx-6 mb-12 flex items-center px-6 pr-14 transition-colors",
          // One height for every caller, whether it draws a button or a
          // title, level with the rail's header.
          PANEL_BAR_HEIGHT,
          stuck && "bg-background border-b",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center">{contentHeader(stuck)}</div>
      </div>
      {/* Preserve the pane spacing independently of its scroll viewport. */}
      <div aria-hidden className="-mt-12 h-px" />
      {/* A page that crashes takes only the pane down: the rail stays, and
          picking another entry clears the error. */}
      <ErrorBoundary resetKey={pathname}>{children}</ErrorBoundary>
    </div>
  );

  return (
    <>
      {/* The rail steps aside below `md`, not below `sm`.
          At `sm` exactly, the dialog is `100vw - 4rem` = 576px and a 224px
          rail took 39% of it: the content pane was left 304px, LESS than the
          342px the same pane gets at a 390px window where the dialog goes
          full screen and the rail is gone. A settings table was therefore at
          its most cramped on a tablet rather than on a phone, and clipped 72
          pixels there — the widest overflow measured anywhere in the app.
          Below `md` the rail is not drawn (see `rail`). */}
      <aside className="bg-sidebar border-sidebar-border w-56 shrink-0 overflow-y-auto border-r max-md:hidden">
        {rail}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <ViewAsBanner inOverlay />
        <ScrollArea
          className="min-h-0 min-w-0 flex-1"
          viewportProps={{
            ref: attach,
            onScroll: (event) => setStuck(event.currentTarget.scrollTop > 4),
          }}
        >
          {content}
        </ScrollArea>
      </div>
    </>
  );
}

/**
 * A message that stands in for the panes (access refused, address unknown): the
 * frame's box is a row, so it takes the width the panes would have had.
 */
export function PanelMessage({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-1 items-center justify-center">{children}</div>;
}
