// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { runStatusValues, type RunStatus } from "@appstrate/core/run-status";
import { cn } from "@appstrate/ui/cn";
import { RunStatusIcon } from "@appstrate/ui/components/run-status";
import { Badge } from "@appstrate/ui/components/badge";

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
}: {
  label: string;
  /** Why the badge is there, for the badge that explains a missing action. */
  title?: string;
  italic?: boolean;
  className?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        "border-border text-muted-foreground shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium tracking-wide uppercase",
        italic && "italic",
        // A badge that explains itself on hover has to stay above a table
        // row's link overlay, or the row takes the hover with the click.
        title && "relative z-10",
        className,
      )}
    >
      {label}
    </span>
  );
}

export function RunStatusBadge({
  status,
  compact,
  unread,
}: {
  /** A run's as its badge says it (`shownRunStatus`); `null` draws the unread dot alone. */
  status: string | null;
  /**
   * The bare icon until its container reaches 32rem (`@lg`), the full badge
   * from there: a table, a row or a card decides, not the screen. Without a
   * container around it, it stays the icon.
   */
  compact?: boolean;
  unread?: boolean;
}) {
  const { t } = useTranslation();
  if (status === null) {
    return unread ? (
      <span className="bg-destructive relative size-2 shrink-0 rounded-full">
        <span className="sr-only">{t("status.unread")}</span>
      </span>
    ) : null;
  }
  const variant: RunStatus = runStatusValues.find((known) => known === status) ?? "pending";
  const icon = <RunStatusIcon status={status} className="h-3 w-3" />;
  const dot = unread && (
    <span className="bg-destructive absolute -top-1 -right-1 size-2 rounded-full" />
  );

  if (!compact) {
    return (
      <span className="relative shrink-0">
        <Badge variant={variant} className="gap-1">
          {icon}
          {t(`status.${status}`, status)}
        </Badge>
        {dot}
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
      {dot}
    </span>
  );
}
