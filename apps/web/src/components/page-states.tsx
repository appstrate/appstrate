// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Plus, SearchX, TriangleAlert, type LucideIcon } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@appstrate/ui/components/empty";
import { errorDetail } from "../lib/mutation-error";
import { ApiError } from "../api/errors";
import { emptyStateTestId, replacingNavigation, type MenuAction } from "../lib/menu-action";
import { DisabledReasonTooltip } from "./disabled-reason-tooltip";
import { SpaceChoiceDropdown } from "./space-choice-menu";

/** The request failed, drawn like the empty state (a bare sentence would read as a rendering failure). Offers no Retry. */
export function ErrorState({
  message,
  error,
  compact,
}: {
  /** A line the caller already wrote. */
  message?: string;
  /** Shown as its translated refusal. */
  error?: unknown;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const detail = message ?? errorDetail(error);
  return (
    <EmptyState
      message={t("error.generic")}
      hint={detail}
      icon={TriangleAlert}
      tone="danger"
      compact={compact}
    />
  );
}

/**
 * A detail page's unreadable resource: missing and forbidden get the same panel, as the API
 * answers them alike. `hint` and `children` are the page's own way forward for that panel
 * (what to ask for, where to go); any other failure shows neither.
 */
export function ResourceErrorState({
  error,
  hint,
  children,
}: {
  error: unknown;
  hint?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
    return (
      <EmptyState
        icon={SearchX}
        message={t("error.resourceUnavailable")}
        hint={hint ?? t("error.resourceUnavailableHint")}
      >
        {children}
      </EmptyState>
    );
  }
  return <ErrorState error={error} />;
}

/**
 * Nothing here: an icon badge ringed by three concentric rings, the sentence, then the
 * way out. `compact` is for a frame that is already an answer (a list card, a tab body);
 * `tone` colours the glyph, the one cue telling a failure from an empty list at a glance.
 */
export function EmptyState({
  message,
  hint,
  compact,
  icon: Icon,
  tone = "neutral",
  children,
}: {
  message: string;
  hint?: React.ReactNode;
  compact?: boolean;
  icon: LucideIcon;
  tone?: "neutral" | "danger";
  children?: React.ReactNode;
}) {
  return (
    <Empty className={compact ? "py-10" : undefined}>
      <EmptyHeader>
        {/* The outermost ring overflows this box on purpose; shrink its height or the padding above and the frame clips it. */}
        <EmptyMedia
          className={cn(
            "relative grid place-items-center",
            compact ? "mb-3 h-28 w-40" : "mb-4 h-32 w-52",
          )}
        >
          <Ring className={compact ? "size-24" : "size-28"} />
          <Ring className={compact ? "size-34 opacity-60" : "size-40 opacity-60"} />
          <Ring className={compact ? "size-44 opacity-35" : "size-52 opacity-35"} />
          <div
            className={cn(
              "bg-card border-border relative grid place-items-center rounded-2xl border",
              compact ? "size-14" : "size-16",
            )}
          >
            <Icon
              className={cn(
                "size-6",
                tone === "danger" ? "text-destructive" : "text-muted-foreground",
              )}
            />
          </div>
        </EmptyMedia>
        <EmptyTitle className={compact ? "text-[0.98rem]" : undefined}>{message}</EmptyTitle>
        {hint && <EmptyDescription className="leading-relaxed">{hint}</EmptyDescription>}
      </EmptyHeader>
      {children && <EmptyContent>{children}</EmptyContent>}
    </Empty>
  );
}

/** A search or filter that matched nothing, with a way back to the whole list when filters can reset. */
export function NoMatchState({
  message,
  onReset,
  resetLabel,
  compact = true,
}: {
  message: string;
  onReset?: () => void;
  /** The button's words; « Tout effacer » unless the way out is not a filter reset. */
  resetLabel?: string;
  compact?: boolean;
}) {
  const { t } = useTranslation("common");
  return (
    <EmptyState message={message} icon={SearchX} compact={compact}>
      {onReset && (
        <Button variant="outline" size="sm" onClick={onReset}>
          {resetLabel ?? t("toolbar.clearAll")}
        </Button>
      )}
    </EmptyState>
  );
}

/**
 * An empty list the space filter alone narrowed: the way out is every space, not a filter reset.
 * `message` is the list's own sentence.
 */
export function SpaceFilterEmpty({ message, showAll }: { message: string; showAll: () => void }) {
  const { t } = useTranslation("common");
  return <NoMatchState message={message} onReset={showAll} resetLabel={t("spaceFilter.showAll")} />;
}

/**
 * The way out of an empty collection: it does what the page's own entry does (one `MenuAction`,
 * handed to both). `onSelect` acts in place, `to` goes to an app route (`onSelect` replacing the
 * navigation when both are given); a `hidden` action renders nothing, a `disabled` one stays,
 * greyed, with its `reason` on it, and one asking for its space opens the menu of them. Drawn with
 * the action's icon, the creation `+` when it names none.
 */
export function EmptyStateAction({
  action,
}: {
  action: Pick<MenuAction, "label" | "onSelect" | "hidden" | "inSpaces"> &
    Partial<Pick<MenuAction, "icon" | "to" | "testId" | "disabled" | "reason">>;
}) {
  if (action.hidden) return null;
  const Icon = action.icon ?? Plus;
  const testId = action.testId && emptyStateTestId(action.testId);
  const content = (
    <>
      <Icon />
      {action.label}
    </>
  );
  if (action.disabled)
    return (
      <DisabledReasonTooltip reason={action.reason}>
        <Button type="button" variant="outline" size="sm" data-testid={testId} disabled>
          {content}
        </Button>
      </DisabledReasonTooltip>
    );
  if (action.to !== undefined && !action.inSpaces)
    return (
      <Button
        variant="outline"
        size="sm"
        data-testid={testId}
        render={<Link to={action.to} onClick={replacingNavigation(action.onSelect)} />}
      >
        {content}
      </Button>
    );
  return (
    <SpaceChoiceDropdown choice={action.inSpaces}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid={testId}
        onClick={action.inSpaces ? undefined : action.onSelect}
      >
        {content}
      </Button>
    </SpaceChoiceDropdown>
  );
}

/** One ring, centred on its parent. */
function Ring({ className }: { className: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "border-border/60 absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border",
        className,
      )}
    />
  );
}
