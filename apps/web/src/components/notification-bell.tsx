// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Bell, CheckCheck } from "lucide-react";
import { CountBadge } from "./count-badge";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import { Separator } from "@appstrate/ui/components/separator";
import { ToggleGroup, ToggleGroupItem } from "@appstrate/ui/components/toggle-group";
import { NotificationItem, NotificationItemSkeleton } from "./notification-item";
import { EmptyState, ErrorState } from "./page-states";
import { useUnreadCount, useMarkAllRead, useNotifications } from "../hooks/use-notifications";
import { useOrgPath } from "../hooks/use-scope";
import type { NotificationItem as Notification } from "../lib/notification-row";

const FILTERS = ["all", "unread"] as const;
type NotificationFilter = (typeof FILTERS)[number];

const FILTER_LABELS = {
  all: "notifications.filterAll",
  unread: "notifications.filterUnread",
} as const satisfies Record<NotificationFilter, string>;

/**
 * The bell's panel, exported for the rendering tests: a closed popover mounts
 * nothing under `renderToStaticMarkup`, so the trigger's chrome is not what a
 * test can look at.
 */
export function NotificationContent({
  unread,
  notifications,
  filter,
  onFilterChange,
  onLeave,
  markAllRead,
  loading = false,
  failed = false,
}: {
  unread: number;
  notifications: readonly Notification[];
  filter: NotificationFilter;
  onFilterChange: (filter: NotificationFilter) => void;
  /** A row, or the way to the history, was followed in this tab. */
  onLeave: () => void;
  markAllRead: () => void;
  /** The list is still being read: the badge may already say N. */
  loading?: boolean;
  /** The list could not be read. */
  failed?: boolean;
}) {
  const { t } = useTranslation("common");
  const orgPath = useOrgPath();
  return (
    <>
      <div className="flex flex-col gap-2 px-4 py-3">
        <div className="flex min-h-6 items-center justify-between">
          <div className="flex items-center gap-2">
            <h4 className="text-sm font-semibold">{t("notifications.ariaLabel")}</h4>
            <CountBadge count={unread} label={t("notifications.ariaLabel")} tone="spark" />
          </div>
          {unread > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-foreground h-auto px-2 py-1 text-xs"
              onClick={markAllRead}
            >
              <CheckCheck className="mr-1.5" />
              {t("notifications.markAllRead")}
            </Button>
          )}
        </div>
        <ToggleGroup<NotificationFilter>
          aria-label={t("toolbar.filters")}
          className="bg-muted desktop-pointer:h-8 h-11 gap-0 self-start rounded-md p-0.5"
          value={[filter]}
          onValueChange={([next]) => next && onFilterChange(next)}
        >
          {FILTERS.map((value) => (
            <ToggleGroupItem
              key={value}
              value={value}
              className="data-pressed:bg-background desktop-pointer:h-7 h-10 px-2.5 text-sm"
            >
              {t(FILTER_LABELS[value])}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <Separator />

      {loading ? (
        <div className="divide-y" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <NotificationItemSkeleton key={i} />
          ))}
        </div>
      ) : failed ? (
        <ErrorState compact />
      ) : notifications.length === 0 ? (
        filter === "unread" ? (
          <EmptyState compact icon={CheckCheck} message={t("notifications.emptyUnread")} />
        ) : (
          <EmptyState compact icon={Bell} message={t("notifications.empty")} />
        )
      ) : (
        // The list alone scrolls, between its fixed head and foot.
        <ul className="max-h-[60dvh] divide-y overflow-y-auto sm:max-h-96">
          {notifications.map((notification) => (
            <li key={notification.id}>
              <NotificationItem notification={notification} onLeave={onLeave} />
            </li>
          ))}
        </ul>
      )}
      <Separator />
      <div className="p-2">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground hover:text-foreground w-full"
          render={<Link to={orgPath("me/notifications")} onClick={onLeave} />}
        >
          {t("notifications.seeAll")}
        </Button>
      </div>
    </>
  );
}

/**
 * The bell and its panel, over every space the reader reaches in the organization, whatever the
 * address. It stands in the header from `md` up and in the drawer's first row below (`className`
 * hides the other one): both read the same count, one opens at a time.
 */
export function NotificationBell({ className }: { className?: string }) {
  const { t } = useTranslation("common");
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<NotificationFilter>("all");
  // Only the badge's count is read on every page; the rows are read while the panel is open.
  const { data: count } = useUnreadCount();
  const {
    data: notifications,
    isPending,
    isError,
    isPlaceholderData,
  } = useNotifications({ unread: filter === "unread", enabled: open });
  const markAllRead = useMarkAllRead();
  const unread = count ?? 0;

  const triggerButton = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className={cn("text-muted-foreground relative shrink-0", className)}
      aria-label={t("notifications.ariaLabel")}
    >
      <Bell size={18} />
      <CountBadge
        count={unread}
        label={t("notifications.ariaLabel")}
        tone="spark"
        className="absolute -top-1 -right-1"
      />
    </Button>
  );

  // A popover from `md` up, a panel from the bottom below: the primitive decides.
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={triggerButton} />
      <PopoverContent align="end" className="w-96 p-0">
        <NotificationContent
          unread={unread}
          notifications={notifications ?? []}
          filter={filter}
          onFilterChange={setFilter}
          onLeave={() => setOpen(false)}
          markAllRead={() => markAllRead.mutate()}
          // The other list's emptiness says nothing of the one on its way.
          loading={isPending || (isPlaceholderData && notifications?.length === 0)}
          failed={isError && notifications === undefined}
        />
      </PopoverContent>
    </Popover>
  );
}
