// SPDX-License-Identifier: Apache-2.0

import { lazy, Suspense, useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import { LibraryBig, Menu, PanelLeft, Settings, X, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { NavOrg } from "@/components/nav-org";
import { NavUser } from "@/components/nav-user";
import { OrgSpaceTile, OrgSwitcher } from "@/components/org-switcher";
import { useContextNames } from "@/hooks/use-context-names";
import { NotificationBell } from "@/components/notification-bell";
import { ShellHeader } from "@/components/shell-header";
import { ProductTabs } from "@/components/product-tabs";
import { Button } from "@appstrate/ui/components/button";
import { ChatSidebarSkeleton } from "@/components/loading-skeletons";
import { SidebarCredits } from "@/components/sidebar-credits";
import { SidebarTips } from "@/components/sidebar-tips";
import { useUnreadRunCount } from "@/hooks/use-run-reads";
import { useUnreadCount } from "@/hooks/use-notifications";
import { usePendingInvitationCount } from "@/hooks/use-invitations";
import { useOrgPath } from "@/hooks/use-scope";
import { useCanReach } from "@/hooks/use-can-reach";
import { usePermissions } from "@/hooks/use-permissions";
import { useSpansSpaces } from "@/hooks/use-spans-spaces";
import { keepsDrawerOpen } from "@/lib/drawer-navigation";
import { KEYBOARD_VIEWPORT_CLASS } from "@appstrate/ui/use-keyboard-viewport";
import { cn } from "@appstrate/ui/cn";
import { ShellBarResizeHandle } from "@/components/shell-bar-resize-handle";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from "@appstrate/ui/components/sidebar";

const APP_SIDEBAR_ID = "app-sidebar";

// The chat's list ships with the chat module's UI, out of the entry chunk; it
// loads INSIDE the frame, so the frame never blanks while it does.
const ChatSidebar = lazy(() =>
  import("../modules/chat/chat-sidebar").then((m) => ({ default: m.ChatSidebar })),
);

/** A footer entry: a link into the Organization shell, never the page on screen. */
function FooterEntry({ to, icon: Icon, label }: { to: string; icon: LucideIcon; label: string }) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton render={<Link to={to} />}>
        <Icon />
        <span>{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** One frame, mounted across a product switch; only its content follows the product. */
export function AppSidebar({ product }: { product: "studio" | "chat" }) {
  const { t } = useTranslation();
  // On a phone the sheet closes once a link took the reader somewhere, except a product tab,
  // which only swaps its content (`lib/drawer-navigation.ts`).
  const { setOpenMobile, isMobile } = useSidebar();
  const { key, state } = useLocation();
  useEffect(() => {
    if (!keepsDrawerOpen(state)) setOpenMobile(false);
  }, [key, state, setOpenMobile]);
  const canReach = useCanReach();
  const ready = usePermissions().ready;
  const orgPath = useOrgPath();
  const catalogueReachable = canReach("/o/:org/catalogue");

  return (
    <Sidebar id={APP_SIDEBAR_ID} className={KEYBOARD_VIEWPORT_CLASS}>
      {/* The frame never scrolls: it is the resize handle's containing block, so the handle spans
          its whole height whatever the column below it scrolls to. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {/* At the header's height so the two rules meet across the shell. */}
        <SidebarHeader className="border-sidebar-border h-header flex-row items-center gap-1 border-b px-2 py-0">
          <div className="min-w-0 flex-1">
            <OrgSwitcher />
          </div>
          <NotificationBell className="md:hidden" />
          <SidebarTrigger className="text-muted-foreground hidden size-7 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 md:inline-flex">
            <PanelLeft className="size-4" />
          </SidebarTrigger>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="shrink-0 md:hidden"
            aria-label={t("btn.close")}
            data-testid="sidebar-close"
            onClick={() => setOpenMobile(false)}
          >
            <X className="size-5" aria-hidden="true" />
          </Button>
        </SidebarHeader>
        <ProductTabs />
        {/* Leave room for a search field and its results. In a short viewport the whole sidebar
          can scroll to the navigation below the list. */}
        <SidebarContent className={cn("gap-0", product === "chat" && "min-h-64 overflow-hidden")}>
          {product === "chat" ? (
            // A refused chat route says so in the page; the list would only fetch what the caller cannot read.
            !ready ? (
              <ChatSidebarSkeleton />
            ) : (
              canReach("/o/:org/s/:space/chat") && (
                <Suspense fallback={<ChatSidebarSkeleton />}>
                  <ChatSidebar />
                </Suspense>
              )
            )
          ) : (
            <>
              <NavOrg />
              <SidebarCredits />
            </>
          )}
        </SidebarContent>
        <SidebarFooter className="gap-0 p-0">
          {/* Desktop only: a phone's drawer keeps its whole height for the navigation. */}
          {!isMobile && <SidebarTips />}
          <SidebarMenu className="px-2 pb-2" hidden={!catalogueReachable}>
            <FooterEntry to={orgPath("catalogue")} icon={LibraryBig} label={t("nav.catalogue")} />
          </SidebarMenu>
          <SidebarMenu className="px-2 pb-2">
            <FooterEntry to={orgPath("settings")} icon={Settings} label={t("nav.settings")} />
          </SidebarMenu>
          <div className="border-sidebar-border border-t p-2">
            <NavUser variant="row" />
          </div>
        </SidebarFooter>
      </div>
      {/* After the scroll wrapper so the separator is not the first tab stop (it is absolute). */}
      <SidebarResizeHandle />
    </Sidebar>
  );
}

/**
 * The sidebar's draggable edge; none on a phone's full-screen drawer or a collapsed sidebar. The
 * collapse is the header's `SidebarTrigger` (and ⌘B), never this edge.
 */
function SidebarResizeHandle() {
  const { isMobile, state } = useSidebar();
  if (isMobile || state === "collapsed") return null;
  return <ShellBarResizeHandle controls={APP_SIDEBAR_ID} />;
}

/**
 * Opens the sidebar while it is off screen (a phone, a collapsed desktop), with the dot of what it
 * hides: unread runs, pending invitations, and on a phone the drawer's bell.
 */
function SidebarOpener({ className }: { className?: string }) {
  const { t } = useTranslation();
  const { toggleSidebar, isMobile, openMobile, state } = useSidebar();
  const { names } = useContextNames();
  const spanning = useSpansSpaces();
  const unreadRuns = useUnreadRunCount({ spanning });
  const { data: notificationCount } = useUnreadCount({ spanning });
  const unreadNotifications = isMobile ? (notificationCount ?? 0) : 0;
  const pendingInvitations = usePendingInvitationCount();
  let label = names ? t("nav.toggleSidebarIn", { current: names }) : t("nav.toggleSidebar");
  if (unreadRuns > 0) label = t("nav.toggleSidebarUnread", { label, count: unreadRuns });
  if (unreadNotifications > 0)
    label = t("nav.toggleSidebarNotifications", { label, count: unreadNotifications });
  if (pendingInvitations > 0)
    label = t("switcher.pendingInvitations", { label, count: pendingInvitations });
  return (
    <Button
      type="button"
      variant="ghost"
      data-testid="sidebar-opener"
      className={cn(
        "desktop-pointer:h-8 hover:text-foreground relative h-11 shrink-0 gap-2 px-2 hover:bg-transparent",
        className,
      )}
      aria-expanded={isMobile ? openMobile : state === "expanded"}
      aria-label={label}
      onClick={toggleSidebar}
    >
      <Menu className="size-5" aria-hidden="true" />
      <OrgSpaceTile surface="canvas" />
      {(unreadRuns > 0 || unreadNotifications > 0 || pendingInvitations > 0) && (
        <span className="ring-canvas bg-destructive pointer-events-none absolute top-1 left-6 size-2 rounded-full ring-2" />
      )}
    </Button>
  );
}

/** The Work shell's header, led by the sidebar's opener wherever the sidebar is off screen. */
export function WorkHeader() {
  const { isMobile, openMobile, state } = useSidebar();
  const collapsed = !isMobile && state === "collapsed";
  return (
    <ShellHeader
      bellInDrawer
      hidden={isMobile && openMobile}
      // Collapsed, the opener takes the sidebar's own inset (`px-2`).
      rowClassName={collapsed && "md:pl-2"}
      leading={<SidebarOpener className={cn("-ml-2", !collapsed && "md:hidden")} />}
    />
  );
}
