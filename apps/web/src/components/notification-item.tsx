// SPDX-License-Identifier: Apache-2.0

import type { MouseEvent } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { Bell, Check } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useNowTick } from "@appstrate/ui/use-now-tick";
import { PackageIcon } from "./package-icon";
import { RelativeTime } from "./relative-time";
import { SkeletonLine } from "./skeleton-line";
import { SpaceNameOf } from "./space-name";
import { TableRowActions } from "./table-row-actions";
import { useCanReachInSpace } from "../hooks/use-can-reach";
import { useCopyNotificationLink } from "../hooks/use-notification-link";
import { useReadNotification } from "../hooks/use-notifications";
import { useStudioScope } from "../hooks/use-scope";
import type { StudioScope } from "../lib/addresses";
import {
  notificationHref,
  notificationPagePath,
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
/** A row's tile, and the header's on the notification's page. */
const RING = { row: "ring-card", bar: "ring-canvas" } as const;
const TILE = { row: "size-8 rounded-lg", bar: "size-7 rounded-md" } as const;

/**
 * A row's text, on the width it has. Narrow (the bell's panel, a phone): the title and the dot, the
 * detail, then the space, the date and the action. From `@md`: the date joins the title's line. The
 * date is drawn once, the grid moves it.
 */
const TEXT_CLASS = "@container min-w-0 flex-1";
const GRID_CLASS =
  "grid grid-cols-[minmax(0,auto)_1fr_auto_0.5rem] gap-x-2 @md:grid-cols-[minmax(0,1fr)_auto_0.5rem]";
const TITLE_CLASS = "col-span-3 row-start-1 min-w-0 text-sm leading-5 font-medium @md:col-span-1";
const TIME_CLASS =
  "text-muted-foreground col-start-2 row-start-3 mt-1 justify-self-start text-xs leading-4 whitespace-nowrap @md:row-start-1 @md:mt-0 @md:leading-5";
const DOT_CLASS = "col-start-4 row-start-1 mt-1.5 size-2 rounded-full @md:col-start-3";
const DETAIL_CLASS = "col-span-full row-start-2 min-w-0 text-xs leading-4";
/** The space and the action: cells of the grid while the date stands between them, then a line. */
const META_CLASS =
  "text-muted-foreground contents text-xs leading-4 @md:col-span-full @md:row-start-3 @md:mt-1 @md:flex @md:min-w-0 @md:items-center @md:gap-1.5";
const SPACE_CLASS = "col-start-1 row-start-3 mt-1 @md:mt-0";
const ACTION_CLASS =
  "col-span-2 col-start-3 row-start-3 mt-1 justify-self-end whitespace-nowrap @md:mt-0 @md:ml-auto @md:shrink-0";
const ROW_CLASS = "flex gap-3 px-4 py-3";
const MENU_CLASS = "shrink-0 py-3 pr-3";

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
          size="sm"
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

type PressedKeys = Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">;

/**
 * A row's handlers: `onRead` runs however the row is followed, and `onLeave` only when this tab goes
 * there. A keyboard activation and a click with a modifier both fire `click`;
 * a middle click fires `auxclick`, as does a right click, which follows nothing.
 */
function followHandlers(onRead: () => void, onLeave?: () => void) {
  return {
    onClick: (event: PressedKeys) => {
      onRead();
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) onLeave?.();
    },
    onAuxClick: (event: Pick<MouseEvent, "button">) => {
      if (event.button === 1) onRead();
    },
  };
}

/**
 * A notification in a list (the bell, the history): one link to where it is answered, which marks
 * it read however it is followed. `onLeave`: this tab goes there (a panel closes), not a new one.
 */
export function NotificationItem({
  notification,
  onLeave,
  menu = false,
}: {
  notification: Notification;
  onLeave?: () => void;
  /** The row's « … », beside the link. */
  menu?: boolean;
}) {
  const { t } = useTranslation(["common", "agents"]);
  const scope = useStudioScope();
  const canReach = useCanReachInSpace();
  const read = useReadNotification({ background: true });
  const now = useNowTick();
  // A list of notifications stands only where the address names an organization.
  if (!scope) return null;
  const row = notificationRow(
    notification,
    (target) => canReach(target, notification.spaceId),
    t,
    scope,
    now,
  );
  const unread = notification.read_at === null;
  return (
    <div className="hover:bg-muted/50 flex transition-colors">
      <Link
        to={notificationHref(notification, row.target, scope)}
        {...followHandlers(() => read(notification), onLeave)}
        className={cn(
          ROW_CLASS,
          "focus-visible:ring-ring min-w-0 flex-1 outline-none focus-visible:ring-2 focus-visible:ring-inset",
        )}
      >
        <NotificationTile subject={notification.subject} kind={row.kind} size="row" />
        <div className={TEXT_CLASS}>
          <span className="sr-only">
            {unread
              ? t("notifications.kindUnread", { kind: t(row.kind.label) })
              : t(row.kind.label)}
            .{" "}
          </span>
          <div className={GRID_CLASS}>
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
            <span aria-hidden className={cn(DOT_CLASS, unread && "bg-destructive")} />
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
              <SpaceNameOf spaceId={notification.spaceId} className={SPACE_CLASS} />
              {row.target && (
                <span className={cn(ACTION_CLASS, "font-medium", unread && "text-foreground")}>
                  {t(row.action)}
                </span>
              )}
            </div>
          </div>
        </div>
      </Link>
      {menu && <NotificationMenu notification={notification} row={row} scope={scope} />}
    </div>
  );
}

function NotificationMenu({
  notification,
  row,
  scope,
}: {
  notification: Notification;
  row: NotificationRow;
  scope: StudioScope;
}) {
  const { t } = useTranslation("common");
  const read = useReadNotification({ background: false });
  const copyLink = useCopyNotificationLink();
  return (
    <div className={MENU_CLASS}>
      <TableRowActions
        menuLabel={t("notifications.moreActions", { title: row.title })}
        actions={[
          {
            id: "open",
            label: t("notifications.openPage"),
            icon: Bell,
            to: notificationPagePath(notification, scope),
          },
          copyLink(row),
          {
            id: "mark-read",
            label: t("notifications.markRead"),
            icon: Check,
            // A question asks until it is settled.
            hidden: notification.read_at !== null || notification.type === "run_input_required",
            onSelect: () => read(notification),
          },
        ]}
      />
    </div>
  );
}

/** {@link NotificationItem} on its way. */
export function NotificationItemSkeleton({ menu = false }: { menu?: boolean }) {
  return (
    <div className="flex">
      <div className={cn(ROW_CLASS, "min-w-0 flex-1")}>
        <Skeleton className={cn("shrink-0", TILE.row)} />
        <div className={TEXT_CLASS}>
          <div className={GRID_CLASS}>
            <div className={TITLE_CLASS}>
              <SkeletonLine className="w-32" />
            </div>
            <SkeletonLine className={cn(TIME_CLASS, "w-12")} />
            <SkeletonLine className={cn(DETAIL_CLASS, "w-full")} />
            <div className={META_CLASS}>
              <SkeletonLine className={cn(SPACE_CLASS, "w-16")} />
              <SkeletonLine className={cn(ACTION_CLASS, "w-20")} />
            </div>
          </div>
        </div>
      </div>
      {menu && (
        <div className={MENU_CLASS}>
          <Skeleton className="size-7" />
        </div>
      )}
    </div>
  );
}
