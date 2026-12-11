// SPDX-License-Identifier: Apache-2.0

/**
 * The Work frame: the ONE layout of both products (Studio and the chat), so switching product
 * does not remount the shared shell (realtime stream, sidebar queries). The realtime sync covers
 * the chat too: a chat turn runs agents.
 */

import { useEffect, type CSSProperties } from "react";
import { useLocation } from "react-router-dom";
import { cn } from "@appstrate/ui/cn";
import { SidebarInset, SidebarProvider } from "@appstrate/ui/components/sidebar";
import { KEYBOARD_VIEWPORT_CLASS, useKeyboardViewport } from "@appstrate/ui/use-keyboard-viewport";
import { AppSidebar, ShellHeader } from "../components/app-shell";
import { ErrorBoundary } from "../components/error-boundary";
import { OrgPagesOutlet } from "../components/route-gate";
import { ShellFrameProvider } from "../components/shell-header-slots";
import { ViewAsBanner } from "../components/view-as-banner";
import { useHome, useStudioReach } from "../hooks/use-can-reach";
import { useWorkScope } from "../hooks/use-current-space";
import { useGlobalRunSync } from "../hooks/use-global-run-sync";
import { useAddress, useCurrentOrgId } from "../hooks/use-scope";
import { isChatAddress } from "../lib/addresses";
import { rememberWorkAddress } from "../stores/scope-memory-store";
import {
  sidebarWidthCss,
  useChatSidebarStore,
  useSidebarStore,
  useSidebarWidthStore,
} from "../stores/sidebar-store";

export function WorkFrame() {
  const studioSidebar = useSidebarStore();
  const chatSidebar = useChatSidebarStore();
  const { pathname, search, hash } = useLocation();
  const address = useAddress();
  const orgId = useCurrentOrgId();
  const home = useHome();
  const studio = useStudioReach();
  const product = isChatAddress(address) ? "chat" : "studio";
  // Without the Studio, a page outside the chat (a file, a notification, a refusal) keeps the
  // chat's navigation, the only one the reader has.
  const navProduct = product === "chat" || (home.kind === "chat" && !studio) ? "chat" : "studio";
  const sidebar = navProduct === "chat" ? chatSidebar : studioSidebar;
  // The sidebar is resizable on desktop in both products (`SidebarResizeHandle`); a phone's drawer
  // sets its own width over this one.
  const sidebarWidth = useSidebarWidthStore((state) => state.width);
  const resizing = useSidebarWidthStore((state) => state.dragging);
  useWorkScope();
  useGlobalRunSync();
  useKeyboardViewport(product === "chat");

  // Where the Organization and Account frames' « Retour » leads (spec §6.6).
  useEffect(() => {
    if (orgId) rememberWorkAddress(orgId, `${pathname}${search}${hash}`);
  }, [orgId, pathname, search, hash]);

  return (
    <ShellFrameProvider>
      <SidebarProvider
        open={sidebar.open}
        onOpenChange={sidebar.setOpen}
        style={{ "--sidebar-width": sidebarWidthCss(sidebarWidth) } as CSSProperties}
        className={cn(
          product === "chat" && `relative min-h-0 overflow-hidden ${KEYBOARD_VIEWPORT_CLASS}`,
          // While dragged, the sidebar's gap and frame (both `[data-side] > div`) follow the
          // pointer instead of easing toward it.
          resizing && "[&>[data-side]>div]:transition-none",
        )}
      >
        <AppSidebar product={navProduct} />
        {/* Studio: the scroll lives HERE, not on an inner div (which would narrow the content
            by the scrollbar width and misalign it with the header). Chat owns its height. */}
        <SidebarInset
          className={
            product === "chat"
              ? "bg-canvas min-h-0 overflow-hidden"
              : "bg-canvas h-dvh overflow-y-auto"
          }
        >
          <ShellHeader />
          {/* Must stay visible on every route, permission-denied pages included. */}
          <ViewAsBanner />
          <div
            className={
              product === "chat"
                ? "flex min-h-0 min-w-0 flex-1 *:flex-1"
                : "max-w-page px-gutter mx-auto w-full pt-8 pb-18"
            }
          >
            <ErrorBoundary resetKey={pathname}>
              <OrgPagesOutlet />
            </ErrorBoundary>
          </div>
        </SidebarInset>
      </SidebarProvider>
    </ShellFrameProvider>
  );
}
