// SPDX-License-Identifier: Apache-2.0

import { useNowTick } from "@appstrate/ui/use-now-tick";
import { formatDateField, formatRelativeTime } from "../lib/format-date";

/**
 * A moment read relative to now (« il y a 3 j »), its exact date and time on hover.
 * `title` replaces the hover text when it needs to say what the date is (« Reconnectée le … »).
 */
export function RelativeTime({
  value,
  title,
  className,
}: {
  value: string;
  title?: string;
  className?: string;
}) {
  const now = useNowTick();
  return (
    <time
      dateTime={value}
      title={title ?? formatDateField(value, "datetime")}
      className={className}
    >
      {formatRelativeTime(value, now)}
    </time>
  );
}
