// SPDX-License-Identifier: Apache-2.0

/**
 * The products, as a segmented control rather than a menu (it stops scaling past four).
 * Icons are plain: the only coloured mark in the column is the organization's.
 * Docs & API is not a product: it is a link out, carried by the profile menu.
 * On a phone a tab leaves the navigation sheet open on the product it picked, the page behind
 * moving to that product's landing (`lib/drawer-navigation.ts`).
 */

import type { ReactNode } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { Blocks, MessageSquare } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { CountBadge } from "@/components/count-badge";
import { useCanReach, useStudioReach } from "@/hooks/use-can-reach";
import { usePermissions } from "@/hooks/use-permissions";
import { useChatUnreadCount, useHasChatSessions } from "@appstrate/module-chat/unread";
import { useChatCan, useShellChatTransport } from "@/modules/chat/use-chat-runtime";
import { isChatTabShown } from "@/lib/chat-tab";
import { KEEP_DRAWER_OPEN } from "@/lib/drawer-navigation";
import { useViewAsHeader } from "@/stores/view-as-store";
import { useAddress, useChatPath, useStudioPath } from "@/hooks/use-scope";
import { chatConversationOf, isChatAddress } from "@/lib/addresses";

interface Product {
  id: string;
  label: string;
  icon: ReactNode;
  to: string;
  active: boolean;
  enabled: boolean;
  /** Unread conversations, on the tab that leads to them. */
  unread?: number;
}

export function ProductTabs() {
  const { t } = useTranslation();
  const address = useAddress();
  const chatPath = useChatPath();
  const studioPath = useStudioPath();
  // The chat in this page's scope: under « Tous les espaces » it is offered where some space opens
  // it, in a space where that space does; writable where it may act (the acting set).
  const canReach = useCanReach();
  const chatReachable = canReach("/o/:org/s/:space/chat");
  const studio = useStudioReach();
  const canWrite = useChatCan()("chat:write");
  const { ready } = usePermissions();
  const previewing = useViewAsHeader() !== null;
  // The chat has no entry in the Studio's navigation: its unread count rides on this tab, the
  // scope's conversations. It stays in the chat, where a folded or scrolled list hides its dots.
  const chatTransport = useShellChatTransport();
  const chatUnread = useChatUnreadCount(chatTransport, chatReachable, chatConversationOf(address));
  const hasChatSessions = useHasChatSessions(chatTransport, chatReachable);
  const chatShown = isChatTabShown({
    reachable: chatReachable,
    canWrite,
    previewing,
    hasOwnSessions: hasChatSessions,
  });

  // The Chat tab is still undecided: its slot is reserved so Studio does not fill the row then split.
  const chatPending =
    !ready || (chatReachable && !canWrite && !previewing && hasChatSessions === undefined);

  // Studio owns every route the chat does not, so it is active whenever the chat is not. Both tabs
  // keep the scope.
  const inChat = isChatAddress(address);

  // The chat leads: it is the reader's home wherever it is theirs (`useHome`).
  const products: Product[] = [
    {
      id: "chat",
      label: t("products.chat"),
      icon: <MessageSquare className="size-4" />,
      to: chatPath(),
      active: inChat,
      enabled: chatShown,
      unread: chatUnread,
    },
    {
      id: "studio",
      label: t("products.studio"),
      icon: <Blocks className="size-4" />,
      to: studioPath(),
      active: !inChat,
      enabled: studio,
    },
  ].filter((p) => p.enabled);

  // A toggle with one choice is noise; a slot still being decided keeps the row.
  const chatDeciding = chatPending && !chatShown;
  const studioDeciding = !ready && !studio;
  const slots = products.length + Number(chatDeciding) + Number(studioDeciding);
  if (slots < 2) return null;
  const activeProduct = products.findIndex((p) => p.active);
  // The slot of the active product, counting a reserved slot before it.
  const activeIndex = activeProduct + Number(chatDeciding);

  return (
    <div className="px-2 pt-4 pb-1">
      <nav
        aria-label={t("products.ariaLabel")}
        className="bg-sidebar-accent/40 relative isolate flex gap-0.5 rounded-lg p-0.5"
      >
        {/* The tabs share the row equally, so one pill marks the active one and slides
            between them, like the indicator of `TabsList`. A slot is the row less its padding
            (`p-0.5`, twice) and gaps (`gap-0.5`, n − 1), over n; the pill moves by a slot and a gap. */}
        {activeProduct >= 0 ? (
          <span
            aria-hidden="true"
            className="bg-card absolute inset-y-0.5 left-0.5 -z-10 rounded-md shadow-sm transition-[translate] duration-200 ease-out motion-reduce:transition-none"
            style={{
              width: `calc((100% - var(--spacing) * ${(slots + 1) * 0.5}) / ${slots})`,
              translate: `calc(${activeIndex} * (100% + var(--spacing) * 0.5))`,
            }}
          />
        ) : null}
        {chatDeciding && <Skeleton className="desktop-pointer:h-7 h-10 flex-1 rounded-md" />}
        {products.map((p) => (
          <Link
            key={p.id}
            to={p.to}
            state={KEEP_DRAWER_OPEN}
            aria-current={p.active ? "page" : undefined}
            className={cn(
              "desktop-pointer:h-7 flex h-10 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2 text-sm font-medium transition-colors",
              p.active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span className="flex shrink-0 items-center justify-center">{p.icon}</span>
            <span className="truncate">{p.label}</span>
            <CountBadge
              count={p.unread ?? 0}
              label={t("products.unread", { count: p.unread })}
              tone="primary"
            />
          </Link>
        ))}
        {studioDeciding && <Skeleton className="desktop-pointer:h-7 h-10 flex-1 rounded-md" />}
      </nav>
    </div>
  );
}
