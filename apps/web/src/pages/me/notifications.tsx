// SPDX-License-Identifier: Apache-2.0

/**
 * Moi ici › Notifications: every notification of the reader in this organization, read or not, over
 * every space they reach, under a heading per day. The filters live in the address.
 */

import { useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Bell, CheckCheck } from "lucide-react";
import { useNowTick } from "@appstrate/ui/use-now-tick";
import { KeysetListFooter, ListToolbar, type FilterSpec } from "../../components/list-toolbar";
import { NotificationHistorySkeleton } from "../../components/loading-skeletons";
import { NotificationItem } from "../../components/notification-item";
import { EmptyState, ErrorState, NoMatchState } from "../../components/page-states";
import { SettingsPageActions } from "../../components/settings/settings-page-actions";
import {
  useMarkAllRead,
  useNotificationHistory,
  useUnreadCount,
} from "../../hooks/use-notifications";
import { dayStyle, groupByDay } from "../../lib/day-groups";
import { formatDay } from "../../lib/format-date";
import { readerFiltered } from "../../lib/list-filters";
import { useListParams } from "../../lib/list-params";
import {
  NOTIFICATION_GROUP_KEYS,
  typesOf,
  type NotificationGroup,
} from "../../lib/notification-groups";
import type { NotificationItem as Notification } from "../../lib/notification-row";

const FILTER_PARAMS = ["kind", "read"] as const;
const READ_STATES = ["unread"] as const;

const GROUP_LABELS: Record<NotificationGroup, string> = {
  runs: "notifications.group.runs",
  messages: "notifications.group.messages",
  connections: "notifications.group.connections",
  tools: "notifications.group.tools",
};

export function MeNotificationsPage() {
  const { t } = useTranslation(["common", "agents"]);
  const list = useListParams(FILTER_PARAMS);
  const groups = list.values("kind", NOTIFICATION_GROUP_KEYS);
  const readStates = list.values("read", READ_STATES);
  const { data: unreadCount } = useUnreadCount();
  const markAllRead = useMarkAllRead();
  const query = useNotificationHistory({
    types: typesOf(groups),
    unread: readStates.includes("unread"),
  });
  const { data, isPending, error } = query;
  const notifications = useMemo(() => data?.pages.flatMap((page) => page.data) ?? [], [data]);

  const filters: FilterSpec[] = [
    {
      id: "kind",
      label: t("agents:runs.filterKind"),
      values: groups,
      options: NOTIFICATION_GROUP_KEYS.map((value) => ({ value, label: t(GROUP_LABELS[value]) })),
      onChange: list.setValues("kind"),
    },
    {
      id: "read",
      label: t("agents:runs.filterRead"),
      values: readStates,
      options: [{ value: "unread", label: t("notifications.filterUnread") }],
      onChange: list.setValues("read"),
    },
  ];
  // A failed background read keeps the rows it had.
  const failed = !!error && !data;

  return (
    <>
      <SettingsPageActions
        primary={{
          id: "mark-all-read",
          label: t("notifications.markAllRead"),
          icon: CheckCheck,
          onSelect: () => markAllRead.mutate(),
          disabled: markAllRead.isPending,
          hidden: !unreadCount,
        }}
      />

      <ListToolbar filters={filters} onReset={list.reset} />

      {failed ? (
        <ErrorState error={error} compact />
      ) : isPending ? (
        <NotificationHistorySkeleton toolbar={false} />
      ) : notifications.length > 0 ? (
        <NotificationDays notifications={notifications} />
      ) : readerFiltered(filters) ? (
        <NoMatchState message={t("notifications.emptyFiltered")} onReset={list.reset} />
      ) : (
        <EmptyState icon={Bell} message={t("notifications.empty")} compact />
      )}

      <KeysetListFooter query={query} loaded={notifications.length} ready={!isPending && !failed} />
    </>
  );
}

/** The loaded rows under the reader's own days. */
function NotificationDays({ notifications }: { notifications: readonly Notification[] }) {
  const { t } = useTranslation("common");
  const headingId = useId();
  const now = new Date(useNowTick());
  const titleOf = (day: string) => {
    const style = dayStyle(day, now);
    if (style === "today") return t("notifications.day.today");
    if (style === "yesterday") return t("notifications.day.yesterday");
    return formatDay(day, style);
  };
  return groupByDay(notifications, ({ createdAt }) => createdAt, now).map(({ day, rows }) => (
    <section key={day} aria-labelledby={`${headingId}-${day}`} className="mb-6">
      <h2
        id={`${headingId}-${day}`}
        className="text-muted-foreground mb-2 text-sm font-medium first-letter:uppercase"
      >
        {titleOf(day)}
      </h2>
      <ul className="bg-card divide-y overflow-hidden rounded-lg border">
        {rows.map((notification) => (
          <li key={notification.id}>
            <NotificationItem notification={notification} menu />
          </li>
        ))}
      </ul>
    </section>
  ));
}
