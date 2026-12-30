// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps, ReactNode } from "react";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { cn } from "@appstrate/ui/cn";
import {
  COMPOSER_HEAD_CLASS,
  ComposerButtonSkeleton,
  ComposerSkeleton as BoxSkeleton,
} from "@appstrate/ui/composer/composer-skeleton";
import { THREAD_WIDTH_CLASS } from "@appstrate/ui/transcript/turn";
import { ExchangeSkeleton } from "@appstrate/ui/transcript/turn-skeleton";
import { PlusIcon, SearchIcon } from "lucide-react";
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@appstrate/ui/components/sidebar";
import {
  DISCLAIMER_CLASS,
  NEW_CONVERSATION_CLASS,
  NEW_CONVERSATION_ICON_CLASS,
  SEARCH_TOGGLE_CLASS,
  THREAD_SIDE_PADDING_CLASS,
} from "./phone-text.ts";

/**
 * A saved conversation while its history loads: the turns it will show, in
 * place, above an inert composer frame of the live one's height. The runtime is
 * not mounted, so the frame is static markup, not the real composer.
 */
export function ConversationSkeleton({
  label,
  placeholder,
  disclaimer,
}: {
  label: string;
  /** The composer's placeholder; null for a reader, who gets no composer. */
  placeholder: ReactNode;
  /** The writer's line under the composer from `md` up (a phone has it in the "+" panel): its text
   *  (`thread.disclaimer`), so it wraps as the live one does, or a bar where it is not loaded yet. */
  disclaimer: ReactNode;
}) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className={cn("flex size-full flex-col overflow-hidden", THREAD_SIDE_PADDING_CLASS)}
    >
      {/* The side padding sits outside the thread's column, as on its viewport. */}
      <div className={cn("mx-auto flex min-h-0 flex-1 flex-col pt-6", THREAD_WIDTH_CLASS)}>
        <ExchangeSkeleton said="w-2/5" activity="w-40" lines={["w-full", "w-11/12", "w-3/5"]} />
        <ExchangeSkeleton said="w-1/3" activity="w-28" lines={["w-full", "w-2/5"]} />
      </div>
      {placeholder === null ? (
        // A reader's footer is the read-only note (`Composer`'s `chat:write` branch).
        <div aria-hidden className={cn("mx-auto pb-4", THREAD_WIDTH_CLASS)}>
          <Skeleton className="h-[46px] w-full rounded-xl" />
        </div>
      ) : (
        <div aria-hidden className={cn("mx-auto flex flex-col gap-2 pb-4", THREAD_WIDTH_CLASS)}>
          <ComposerSkeleton placeholder={placeholder} />
          <div className={cn(DISCLAIMER_CLASS, "self-center")}>{disclaimer}</div>
        </div>
      )}
    </div>
  );
}

/** The box while a conversation loads: on a phone the "+" alone holds the settings and the limit. */
export function ComposerSkeleton({
  head,
  limited = false,
  ...box
}: Omit<ComponentProps<typeof BoxSkeleton>, "tools"> & {
  /** The limit chip is drawn: a new conversation started in a selected space is limited to it. */
  limited?: boolean;
}) {
  return (
    <BoxSkeleton
      {...box}
      head={<div className={COMPOSER_HEAD_CLASS}>{head}</div>}
      tools={
        <div className="flex items-center gap-1.5 max-md:hidden">
          <ComposerButtonSkeleton />
          {limited && (
            <Skeleton className="desktop-pointer:h-7 h-10 w-44 rounded-full @max-md/composer:hidden" />
          )}
        </div>
      }
    />
  );
}

/**
 * The conversation list's rows while they load, inside its `SidebarMenu`: under a date group's
 * label (`dated`, the list's shape outside a search) or bare (search results), five rows of
 * `ConversationRow`'s box — its height, and its right padding, which keeps room for the row's
 * « … » on touch and so sets where the space tiles end.
 */
export function ConversationGroupSkeleton({ dated }: { dated: boolean }) {
  const rows = Array.from({ length: 5 }, (_, i) => (
    <SidebarMenuItem key={i}>
      <div
        data-sidebar="menu-skeleton"
        className="desktop-pointer:h-8 desktop-pointer:pr-2 flex h-12 items-center gap-2 rounded-md px-2 pr-11"
      >
        <Skeleton className="h-4 w-3/5" />
        <Skeleton className="ml-auto size-4 shrink-0 rounded-sm" />
      </div>
    </SidebarMenuItem>
  ));
  if (!dated) return rows;
  return (
    <li aria-hidden className="flex flex-col gap-1">
      <SidebarGroupLabel className="desktop-pointer:h-6 mt-1 h-10 justify-start gap-1 px-2">
        <Skeleton className="h-3 w-16" />
        <Skeleton className="size-3 rounded-sm" />
      </SidebarGroupLabel>
      <ul className="flex flex-col gap-1">{rows}</ul>
    </li>
  );
}

/**
 * `ChatConversationList` while the host has not mounted it yet (its permissions and chunk load):
 * a writer's list as it loads, the one that has « Nouvelle conversation » — that row real (the
 * surface's primary action), disabled, with its magnifier; then the rows under a date group's label.
 */
export function ConversationListSkeleton({ newConversation }: { newConversation: string }) {
  return (
    <>
      <SidebarGroup className="pb-0">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              disabled
              tooltip={newConversation}
              className={NEW_CONVERSATION_CLASS}
            >
              <span className={NEW_CONVERSATION_ICON_CLASS}>
                <PlusIcon />
              </span>
              <span>{newConversation}</span>
            </SidebarMenuButton>
            <span aria-hidden className={cn(SEARCH_TOGGLE_CLASS, "absolute top-0 right-0")}>
              <SearchIcon />
            </span>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
      <SidebarGroup className="min-h-0 flex-1 pt-0 group-data-[collapsible=icon]:hidden">
        <SidebarMenu>
          <ConversationGroupSkeleton dated />
        </SidebarMenu>
      </SidebarGroup>
    </>
  );
}
