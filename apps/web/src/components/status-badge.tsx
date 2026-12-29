// SPDX-License-Identifier: Apache-2.0

import type { LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { runStatusValues, type RunStatus } from "@appstrate/core/run-status";
import { cn } from "@appstrate/ui/cn";
import { RunStatusIcon } from "@appstrate/ui/components/run-status";
import { Badge } from "@appstrate/ui/components/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";

/**
 * The outline counterpart to {@link RunStatusBadge}: it qualifies WHAT a row is
 * ("Inline", "Distant", "Supprimé") where the status badge says how it ended.
 *
 * Shared by the run provenance badges (`RunProvenanceBadges`: run table, run
 * cards, dashboard, run-detail header) and the catalogue's "auto-installed"
 * badge, so the class string has one home.
 */
export function MetaBadge({
  label,
  title,
  italic,
  className,
  narrowIcon: NarrowIcon,
}: {
  label: string;
  /** Why the badge is there, for the badge that explains a missing action. */
  title?: string;
  italic?: boolean;
  className?: string;
  /** Stands for the word where a table is narrow (`DataTable`'s container, below 32rem). */
  narrowIcon?: LucideIcon;
}) {
  const badge = (
    <span
      title={title}
      className={cn(
        "border-border text-muted-foreground shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium tracking-wide uppercase",
        italic && "italic",
        // A badge that explains itself on hover has to stay above a table
        // row's link overlay, or the row takes the hover with the click.
        title && "relative z-10",
        NarrowIcon && "hidden @lg/table:inline",
        className,
      )}
    >
      {label}
    </span>
  );
  if (!NarrowIcon) return badge;
  return (
    <>
      <NarrowIcon
        className="text-muted-foreground size-3.5 shrink-0 @lg/table:hidden"
        role="img"
        aria-label={title ?? label}
      />
      {badge}
    </>
  );
}

/**
 * A run's status as its icon alone, at every width: its word on hover, and for screen readers.
 * For a list read down, where the same word on every line would only repeat itself. `unread` marks
 * what the reader has not opened yet.
 */
export function RunStatusMark({ status, unread }: { status: string; unread?: boolean }) {
  const { t } = useTranslation();
  const word = t(`status.${status}`, status);
  return (
    <Tooltip>
      {/* Not focusable: a stop per line, and a click on it would no longer open the line (`handOver`). */}
      <TooltipTrigger render={<span className="relative flex shrink-0" />}>
        <RunStatusIcon status={status} className="size-4" />
        <span className="sr-only">{word}</span>
        {/* Cut out of the icon by the row's ground: a failed run's is the dot's own red. */}
        {unread && (
          <span className="bg-destructive absolute -top-1 -right-1 size-2 rounded-full ring-2 ring-(--tile-ring)" />
        )}
      </TooltipTrigger>
      <TooltipContent>{word}</TooltipContent>
    </Tooltip>
  );
}

export function RunStatusBadge({
  status,
  compact,
}: {
  /** A run's as its badge says it (`shownRunStatus`). */
  status: string;
  /**
   * The bare icon until its container reaches 32rem (`@lg`), the full badge
   * from there: a table, a row or a card decides, not the screen. Without a
   * container around it, it stays the icon.
   */
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const variant: RunStatus = runStatusValues.find((known) => known === status) ?? "pending";
  const icon = <RunStatusIcon status={status} className="h-3 w-3" />;

  if (!compact) {
    return (
      <span className="relative shrink-0">
        <Badge variant={variant} className="gap-1">
          {icon}
          {t(`status.${status}`, status)}
        </Badge>
      </span>
    );
  }

  return (
    <span className="relative shrink-0">
      {/* A narrow container: the bare icon, toned by its status (its word for screen readers). */}
      <span className="@lg:hidden [&_svg]:h-4 [&_svg]:w-4">
        {icon}
        <span className="sr-only">{t(`status.${status}`, status)}</span>
      </span>
      {/* From a 32rem container: the full badge. */}
      <Badge variant={variant} className="hidden gap-1 @lg:inline-flex">
        {icon}
        {t(`status.${status}`, status)}
      </Badge>
    </span>
  );
}
