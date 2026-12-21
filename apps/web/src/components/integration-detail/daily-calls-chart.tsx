// SPDX-License-Identifier: Apache-2.0

/**
 * Calls per day as stacked bars, succeeded under failed, drawn in CSS on one axis. Each day is one
 * stop of a roving tab index, so ninety days cost one Tab; hovered or focused it is read on the
 * line above the plot, and its accessible name says the same: the chart's text alternative.
 */

import { useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Link, type To } from "react-router";
import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import {
  barSegments,
  dayAtKey,
  scaleTop,
  standoutDay,
  sumCalls,
  tickIndexes,
  type DailyCalls,
} from "../../lib/daily-calls";
import { formatDay } from "../../lib/format-date";
import { formatNumber } from "../../lib/format-number";
import { SkeletonLine } from "../skeleton-line";

const SUCCEEDED = "bg-primary";
const FAILED = "bg-destructive";
const PLOT_HEIGHT = "h-40";
const COMPACT_HEIGHT = "h-18";

/** « 26 appels, dont 11 en échec », or « 11 échecs » where only the failures are counted. */
function figuresText(
  t: TFunction,
  { calls, failed }: Pick<DailyCalls, "calls" | "failed">,
  failedOnly: boolean,
) {
  if (failedOnly)
    return t("integration.usage.failures", { count: failed, value: formatNumber(failed) });
  const counted = t("integration.usage.calls", { count: calls, value: formatNumber(calls) });
  return failed
    ? t("integration.usage.callsFailed", { calls: counted, failed: formatNumber(failed) })
    : counted;
}

function dayText(t: TFunction, day: DailyCalls, failedOnly: boolean) {
  return t("integration.usage.chart.day", {
    day: formatDay(day.date, "long"),
    figures: figuresText(t, day, failedOnly),
  });
}

export function DailyCallsChart({
  days,
  dayHref,
  compact = false,
  chosenDay,
  failedOnly = false,
}: {
  /** Every day of the period, those without a call included. */
  days: readonly DailyCalls[];
  /** Where a day leads: its calls. */
  dayHref: (date: string) => To;
  /** Above the list of these calls: lower, and read as their count rather than for its worst day. */
  compact?: boolean;
  /** The day the list is narrowed to. */
  chosenDay?: string;
  /** `days` counts the failures alone. */
  failedOnly?: boolean;
}) {
  const { t } = useTranslation("settings");
  const last = days.length - 1;
  const chosen = days.findIndex((day) => day.date === chosenDay);
  const [hovered, setHovered] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const [tabStop, setTabStop] = useState(chosen < 0 ? last : chosen);
  const active = hovered ?? focused;
  const read = days[active ?? chosen];
  const worst = compact ? null : standoutDay(days);
  const top = scaleTop(Math.max(...days.map((day) => day.calls)));

  const onKeyDown = (e: KeyboardEvent<HTMLOListElement>) => {
    const target = dayAtKey(e.key, focused ?? tabStop, last);
    if (target === null) return;
    e.preventDefault();
    (e.currentTarget.children[target]?.firstElementChild as HTMLElement | null)?.focus();
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="min-h-5 text-sm tabular-nums" data-testid="daily-calls-readout">
          {read
            ? dayText(t, read, failedOnly)
            : worst
              ? t("integration.usage.chart.worst", {
                  day: formatDay(worst.date, "long"),
                  figures: figuresText(t, worst, failedOnly),
                })
              : t("integration.usage.chart.total", {
                  figures: figuresText(t, sumCalls(days), failedOnly),
                })}
        </p>
        <ul className="text-muted-foreground flex items-center gap-4 text-xs">
          {!failedOnly && (
            <li className="flex items-center gap-1.5">
              <span aria-hidden className={cn("size-2 rounded-[2px]", SUCCEEDED)} />
              {t("integration.usage.chart.succeeded")}
            </li>
          )}
          <li className="flex items-center gap-1.5">
            <span aria-hidden className={cn("size-2 rounded-[2px]", FAILED)} />
            {t("integration.usage.chart.failed")}
          </li>
        </ul>
      </div>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
        {/* Half a line over the plot at each end, so each figure is centred on its gridline. */}
        <div
          aria-hidden
          className="text-muted-foreground -my-2 flex flex-col justify-between text-right text-xs leading-4 tabular-nums"
        >
          {[top, top / 2, 0].map((value) => (
            <span key={value}>{formatNumber(value)}</span>
          ))}
        </div>
        <div className={cn("relative", compact ? COMPACT_HEIGHT : PLOT_HEIGHT)}>
          <div aria-hidden className="absolute inset-0 flex flex-col justify-between">
            <span className="border-border/60 border-t" />
            <span className="border-border/60 border-t" />
            <span className="border-border border-t" />
          </div>
          <ol
            aria-label={t("integration.usage.chart.title")}
            className="absolute inset-0 flex"
            onKeyDown={onKeyDown}
            onPointerLeave={() => setHovered(null)}
          >
            {days.map((day, index) => (
              <li
                key={day.date}
                className="h-full min-w-0 flex-1"
                onPointerEnter={() => setHovered(index)}
              >
                <Link
                  to={dayHref(day.date)}
                  tabIndex={index === tabStop ? 0 : -1}
                  aria-label={dayText(t, day, failedOnly)}
                  aria-current={index === chosen || undefined}
                  onFocus={() => {
                    setFocused(index);
                    setTabStop(index);
                  }}
                  onBlur={() => setFocused(null)}
                  className={cn(
                    "focus-visible:outline-ring block h-full px-[0.5px] focus-visible:outline-2 sm:px-px",
                    (index === active || index === chosen) && "bg-muted",
                    chosen >= 0 && index !== chosen && "opacity-40",
                  )}
                >
                  <DayBar day={day} top={top} />
                </Link>
              </li>
            ))}
          </ol>
        </div>
        <div
          aria-hidden
          className="text-muted-foreground relative col-start-2 mt-2 h-4 text-xs leading-4 whitespace-nowrap"
        >
          {tickIndexes(days.length).map((index) => (
            <span
              key={index}
              className={cn(
                "absolute",
                index === 0 ? "left-0" : index === last ? "right-0" : "-translate-x-1/2",
              )}
              style={
                index === 0 || index === last
                  ? undefined
                  : { left: `${((index + 0.5) / days.length) * 100}%` }
              }
            >
              {formatDay(days[index]!.date, "short")}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/** One failure among thousands stays visible: a failed segment is never under 3 px. */
function DayBar({ day, top }: { day: DailyCalls; top: number }) {
  const { succeeded, failed } = barSegments(day, top);
  return (
    <span className="mx-auto flex h-full max-w-10 flex-col justify-end gap-0.5">
      {failed > 0 && (
        <span
          className={cn("min-h-[3px] shrink-0 rounded-t-[3px]", FAILED)}
          style={{ height: `${failed}%` }}
        />
      )}
      {succeeded > 0 && (
        <span
          className={cn("min-h-px", SUCCEEDED, failed === 0 && "rounded-t-[3px]")}
          style={{ height: `${succeeded}%` }}
        />
      )}
    </span>
  );
}

export function DailyCallsChartSkeleton({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex flex-col gap-4">
      <SkeletonLine className="w-56 max-w-full text-sm leading-5" />
      <Skeleton className={cn("w-full rounded-md", compact ? COMPACT_HEIGHT : PLOT_HEIGHT)} />
      <SkeletonLine className="-mt-2 w-full text-xs leading-4" />
    </div>
  );
}
