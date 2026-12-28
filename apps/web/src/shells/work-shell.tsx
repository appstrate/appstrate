// SPDX-License-Identifier: Apache-2.0

/**
 * The Work shell (`/o/:org/s/:space/…`): the ONE layout of the Studio and the chat, so switching
 * product does not remount the realtime stream or the sidebar's queries (a chat turn runs agents).
 */

import type { ReactNode } from "react";
import { useLocation } from "react-router";
import { cn } from "@appstrate/ui/cn";
import { SidebarInset, SidebarProvider } from "@appstrate/ui/components/sidebar";
import { KEYBOARD_VIEWPORT_CLASS, useKeyboardViewport } from "@appstrate/ui/use-keyboard-viewport";
import { AppSidebar, WorkHeader } from "../components/app-shell";
import { ErrorBoundary } from "../components/error-boundary";
import { OrgPagesOutlet } from "../components/route-gate";
import { HeaderSlotOutlet, ShellFrameProvider } from "../components/shell-header-slots";
import { ViewAsBanner } from "../components/view-as-banner";
import { useHome, useStudioReach } from "../hooks/use-can-reach";
import { useWorkScope } from "../hooks/use-current-space";
import { useGlobalRunSync } from "../hooks/use-global-run-sync";
import { usePageCovered } from "../hooks/use-page-covered";
import { useAddress } from "../hooks/use-scope";
import { isChatAddress } from "../lib/addresses";
import { FILLED_PAGE, PAGE_COLUMN } from "../lib/page-column";
import {
  sidebarWidthStyle,
  useChatSidebarStore,
  useSidebarStore,
  useSidebarWidthStore,
} from "../stores/sidebar-store";

/**
 * The page under its header and, beside them, the side panel a page may dock (`ShellPanel`), which
 * is placed over this row and may cover the page whole. Studio: the scroll lives on the inset, not
 * on an inner div (which would narrow the content by the scrollbar width and misalign it with the
 * header). Chat owns its height.
 */
function WorkPage({ product, children }: { product: "studio" | "chat"; children: ReactNode }) {
  const covered = usePageCovered();
  return (
    // The closed panel waits past the right edge.
    <div className="relative flex min-h-0 flex-1 overflow-x-clip">
      <SidebarInset
        inert={covered}
        // `isolate`: the page's raised layers (its header, a line's controls) stay under the panel.
        className={cn(
          "bg-canvas isolate min-h-0",
          product === "chat" ? "overflow-hidden" : "overflow-y-auto",
        )}
      >
        {children}
      </SidebarInset>
      <HeaderSlotOutlet slot="panel" className="shrink-0" />
    </div>
  );
}

export function WorkShell() {
  const studioSidebar = useSidebarStore();
  const chatSidebar = useChatSidebarStore();
  const { pathname } = useLocation();
  const address = useAddress();
  const home = useHome();
  const studio = useStudioReach();
  const product = isChatAddress(address) ? "chat" : "studio";
  // Without the Studio, a page outside the chat (a file, a notification, a refusal) keeps the
  // chat's navigation, the only one the reader has.
  const navProduct = product === "chat" || (home.kind === "chat" && !studio) ? "chat" : "studio";
  const sidebar = navProduct === "chat" ? chatSidebar : studioSidebar;
  // One width with the Account and Organization rails; a phone's drawer sets its own over it.
  const sidebarWidth = useSidebarWidthStore((state) => state.width);
  const resizing = useSidebarWidthStore((state) => state.dragging);
  useWorkScope();
  useGlobalRunSync();
  useKeyboardViewport(product === "chat");

  return (
    <ShellFrameProvider>
      <SidebarProvider
        open={sidebar.open}
        onOpenChange={sidebar.setOpen}
        style={sidebarWidthStyle(sidebarWidth)}
        className={cn(
          product === "chat" && `relative min-h-0 overflow-hidden ${KEYBOARD_VIEWPORT_CLASS}`,
          // While dragged, the sidebar's gap and frame (both `[data-side] > div`) follow the
          // pointer instead of easing toward it.
          resizing && "[&>[data-side]>div]:transition-none",
        )}
      >
        <AppSidebar product={navProduct} />
        <div
          className={cn("flex min-w-0 flex-1 flex-col", product === "chat" ? "min-h-0" : "h-dvh")}
        >
          {/* Above the page and its panel: visible on every route, permission-denied pages
              included, and whatever the panel covers. */}
          <ViewAsBanner />
          <WorkPage product={product}>
            <WorkHeader />
            <div
              className={
                product === "chat"
                  ? "flex min-h-0 min-w-0 flex-1 *:flex-1"
                  : cn(PAGE_COLUMN, FILLED_PAGE)
              }
            >
              <ErrorBoundary resetKey={pathname}>
                <OrgPagesOutlet />
              </ErrorBoundary>
            </div>
          </WorkPage>
        </div>
      </SidebarProvider>
    </ShellFrameProvider>
  );
}
