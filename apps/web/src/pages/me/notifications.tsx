// SPDX-License-Identifier: Apache-2.0

/**
 * Moi ici › Notifications: every notification of the reader in this organization, read or not, over
 * every space they reach, under a heading per day. The switch and the filter live in the address.
 */

import { useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Bell, CheckCheck } from "lucide-react";
import { useNowTick } from "@appstrate/ui/use-now-tick";
import { KeysetListFooter, ListToolbar, type FilterSpec } from "../../components/list-toolbar";
import { NotificationHistorySkeleton } from "../../components/loading-skeletons";
import { NotificationItem } from "../../components/notification-item";
import { NotificationReadSwitch } from "../../components/notification-read-switch";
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
import type { NotificationItem as Notification } from "../../lib/notification-row";

const FILTER_PARAMS = ["kind", "read"] as const;
const READ_STATES = ["unread"] as const;

/** The kinds the history filters on, and the wire types each one stands for. */
const GROUPS = {
  runs: { label: "notifications.group.runs", types: ["run_failed", "run_input_required"] },
  messages: { label: "notifications.group.messages", types: ["agent_message"] },
  connections: {
    label: "notifications.group.connections",
    types: ["credential_needs_reconnection", "connection_scopes_requested", "connection_requested"],
  },
  tools: { label: "notifications.group.tools", types: ["integration_tools_review"] },
} as const satisfies Record<string, { label: string; types: readonly Notification["type"][] }>;
const GROUP_KEYS = Object.keys(GROUPS) as (keyof typeof GROUPS)[];

export function MeNotificationsPage() {
  const { t } = useTranslation(["common", "agents"]);
  const list = useListParams(FILTER_PARAMS);
  const groups = list.values("kind", GROUP_KEYS);
  const unread = list.values("read", READ_STATES).length > 0;
  const { data: unreadCount } = useUnreadCount();
  const query = useNotificationHistory({
    types: groups.length > 0 ? groups.flatMap((group) => [...GROUPS[group].types]) : undefined,
    unread,
  });
  const { data, isPending, error } = query;
  const notifications = useMemo(() => data?.pages.flatMap((page) => page.data) ?? [], [data]);
  const markAllRead = useMarkAllRead(notifications);

  const filters: FilterSpec[] = [
    {
      id: "kind",
      label: t("agents:runs.filterKind"),
      values: groups,
      options: GROUP_KEYS.map((value) => ({ value, label: t(GROUPS[value].label) })),
      onChange: list.setValues("kind"),
    },
  ];
  // A failed background read keeps the rows it had.
  const failed = !!error && !data;
  const count = notifications.length;

  return (
    <>
      <SettingsPageActions
        primary={{
          id: "mark-all-read",
          label: t("notifications.markAllRead"),
          icon: CheckCheck,
          onSelect: () => markAllRead.mutate(),
          disabled: markAllRead.unavailable,
          // It would also read the kinds the filter leaves out of sight, for good.
          hidden: !unreadCount || groups.length > 0,
        }}
      />

      <ListToolbar
        lead={
          <NotificationReadSwitch
            value={unread ? "unread" : "all"}
            onChange={(value) => list.setValues("read")(value === "unread" ? [value] : [])}
          />
        }
        filters={filters}
        // The switch is no filter of that row: it stays as it is.
        onReset={() => list.setValues("kind")([])}
      />

      {failed ? (
        <ErrorState error={error} compact />
      ) : isPending ? (
        <NotificationHistorySkeleton toolbar={false} />
      ) : count > 0 ? (
        <NotificationDays notifications={notifications} />
      ) : readerFiltered(filters) ? (
        <NoMatchState message={t("notifications.emptyFiltered")} onReset={list.reset} />
      ) : unread ? (
        <EmptyState icon={CheckCheck} message={t("notifications.emptyUnread")} compact />
      ) : (
        <EmptyState icon={Bell} message={t("notifications.empty")} compact />
      )}

      <KeysetListFooter
        query={query}
        loaded={count}
        count={
          count > 0
            ? t(query.hasNextPage ? "notifications.countLoaded" : "notifications.count", { count })
            : undefined
        }
        ready={!isPending && !failed}
      />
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
