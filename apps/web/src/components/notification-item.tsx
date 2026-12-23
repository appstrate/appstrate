// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { Bell } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { PackageIcon } from "./package-icon";
import { RelativeTime } from "./relative-time";
import { SkeletonLine } from "./skeleton-line";
import { SpaceNameOf } from "./space-name";
import { useCanReachInSpace } from "../hooks/use-can-reach";
import { useReadNotification } from "../hooks/use-notifications";
import { useStudioScope } from "../hooks/use-scope";
import {
  followHandlers,
  notificationHref,
  notificationRow,
  type NotificationItem as Notification,
  type NotificationRow,
} from "../lib/notification-row";

const TONE = {
  destructive: "bg-destructive text-destructive-foreground",
  warning: "bg-warning text-background",
  info: "bg-primary text-primary-foreground",
} as const;

/** The badge is cut out of what the tile stands on: a list's surface, a page's head. */
const RING = { sm: "ring-card", md: "ring-background" } as const;
const TILE = { sm: "size-8 rounded-lg", md: "size-10 rounded-[10px]" } as const;
const TITLE_CLASS = "min-w-0 flex-1 text-sm leading-5 font-medium";
const TIME_CLASS = "text-muted-foreground shrink-0 text-xs leading-5";
const DETAIL_CLASS = "text-xs leading-4";
const META_CLASS = "text-muted-foreground mt-1 flex min-w-0 items-center gap-1.5 text-xs leading-4";
const ROW_CLASS = "flex gap-3 px-4 py-3";

/**
 * What a notification is about, its kind's glyph on the corner. Decorative: the row says the kind
 * in words.
 */
export function NotificationTile({
  subject,
  kind,
  size,
}: {
  subject: Notification["subject"];
  kind: NotificationRow["kind"];
  size: keyof typeof TILE;
}) {
  const Glyph = kind.icon;
  return (
    <span aria-hidden className="relative h-fit shrink-0">
      {subject ? (
        <PackageIcon
          type={subject.type}
          id={subject.packageId}
          name={subject.display_name}
          icon={subject.icon}
          color={subject.color}
          size={size}
          className={TILE[size]}
        />
      ) : (
        <span
          className={cn(
            "bg-muted text-muted-foreground flex items-center justify-center",
            TILE[size],
          )}
        >
          <Bell className="size-1/2" />
        </span>
      )}
      <span
        className={cn(
          "absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full ring-2",
          RING[size],
          TONE[kind.tone],
        )}
      >
        <Glyph className="size-2.5" strokeWidth={2.5} />
      </span>
    </span>
  );
}

/**
 * A notification in a list: one link to where it is answered, which marks it read however it is
 * followed. `onLeave`: this tab goes there (a panel closes), not a new one.
 */
export function NotificationItem({
  notification,
  onLeave,
}: {
  notification: Notification;
  onLeave?: () => void;
}) {
  const { t } = useTranslation(["common", "agents"]);
  const scope = useStudioScope();
  const canReach = useCanReachInSpace();
  const read = useReadNotification();
  // A list of notifications stands only where the address names an organization.
  if (!scope) return null;
  const row = notificationRow(
    notification,
    (target) => canReach(target, notification.spaceId),
    t,
    scope,
  );
  const unread = notification.read_at === null;
  return (
    <Link
      to={notificationHref(notification, row.target, scope)}
      {...followHandlers(() => read(notification), onLeave)}
      className={cn(
        ROW_CLASS,
        "hover:bg-muted/50 focus-visible:ring-ring transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset",
      )}
    >
      <NotificationTile subject={notification.subject} kind={row.kind} size="sm" />
      <div className="min-w-0 flex-1">
        <span className="sr-only">
          {unread ? t("notifications.kindUnread", { kind: t(row.kind.label) }) : t(row.kind.label)}
          .{" "}
        </span>
        <div className="flex items-start gap-2">
          <span
            className={cn(
              TITLE_CLASS,
              "line-clamp-2 break-words",
              !unread && "text-muted-foreground font-normal",
            )}
          >
            {row.title}
          </span>
          <RelativeTime value={notification.createdAt} className={TIME_CLASS} />
          {/* Its place is kept on a read row, so every date lines up. */}
          <span
            aria-hidden
            className={cn("mt-1.5 size-2 shrink-0 rounded-full", unread && "bg-destructive")}
          />
        </div>
        {row.detail && (
          <p
            className={cn(
              DETAIL_CLASS,
              "line-clamp-2 break-words",
              !unread && "text-muted-foreground",
            )}
          >
            {row.detail}
          </p>
        )}
        <div className={META_CLASS}>
          <SpaceNameOf spaceId={notification.spaceId} />
          {row.sender && (
            <span className="min-w-0 truncate">
              {t("notifications.agentMessageFrom", { agent: row.sender })}
            </span>
          )}
          {row.target && (
            <span className={cn("ml-auto shrink-0 font-medium", unread && "text-foreground")}>
              {t(row.action)}
            </span>
          )}
        </div>
      </div>
    </Link>
  );
}

/** {@link NotificationItem} on its way. */
export function NotificationItemSkeleton() {
  return (
    <div className={ROW_CLASS}>
      <Skeleton className={cn("shrink-0", TILE.sm)} />
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <div className={TITLE_CLASS}>
            <SkeletonLine className="w-32" />
          </div>
          <SkeletonLine className={cn(TIME_CLASS, "w-12")} />
          <span className="size-2 shrink-0" />
        </div>
        <SkeletonLine className={cn(DETAIL_CLASS, "w-full")} />
        <div className={cn(META_CLASS, "justify-between")}>
          <SkeletonLine className="w-24" />
          <SkeletonLine className="w-20" />
        </div>
      </div>
    </div>
  );
}
