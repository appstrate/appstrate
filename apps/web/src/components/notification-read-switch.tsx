// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { ToggleGroup, ToggleGroupItem } from "@appstrate/ui/components/toggle-group";

const FILTERS = ["all", "unread"] as const;
export type NotificationReadFilter = (typeof FILTERS)[number];

const LABELS = {
  all: "notifications.filterAll",
  unread: "notifications.filterUnread",
} as const satisfies Record<NotificationReadFilter, string>;

/** « Toutes · Non lues », of the bell and of the history alike. */
export function NotificationReadSwitch({
  value,
  onChange,
}: {
  value: NotificationReadFilter;
  onChange: (value: NotificationReadFilter) => void;
}) {
  const { t } = useTranslation(["common", "agents"]);
  return (
    <ToggleGroup<NotificationReadFilter>
      aria-label={t("agents:runs.filterRead")}
      className="bg-muted desktop-pointer:h-8 h-11 w-fit shrink-0 gap-0 rounded-md p-0.5"
      value={[value]}
      onValueChange={([next]) => next && onChange(next)}
    >
      {FILTERS.map((filter) => (
        <ToggleGroupItem
          key={filter}
          value={filter}
          className="data-pressed:bg-background desktop-pointer:h-7 h-10 px-2.5 text-sm"
        >
          {t(LABELS[filter])}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
