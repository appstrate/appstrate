// SPDX-License-Identifier: Apache-2.0

/**
 * A detail page's identity and controls, on the shell header's one row: its tile, title and pill
 * close the trail, its actions stand left of the bell. Its tab bar (`HeaderTabBar` in
 * `detail-tabs.tsx`) is the header's only other row, drawn when there is a tab to choose.
 *
 * Like every piece of the shell's slots it is a portal, so what it renders keeps
 * the page's context and leaves with the page.
 */

import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useBreadcrumb } from "@/stores/breadcrumb-store";
import { DeedSkeleton, SkeletonLine } from "@/components/skeleton-line";
import type { BreadcrumbEntry } from "@/stores/breadcrumb-store";
import { ShellTrailContent } from "@/components/shell-breadcrumb";
import { ShellHeaderActions, ShellHeaderTabs } from "@/components/shell-header-slots";
import { HeaderTabBar, type DetailTab } from "@/components/detail-tabs";
import { useSpansSpaces } from "@/hooks/use-spans-spaces";
import { BAR_SPACE } from "@/lib/detail-bar";
import { routeOf } from "@/lib/route-match";
import { isListRow } from "@/lib/space-lists";
import { WorkingSpaceName } from "@/components/space-name";

const TITLE_CLASS = "text-foreground min-w-0 truncate text-[15px] leading-6 font-semibold";

/**
 * The page's own `spaces` when it names them, else, in « Tous les espaces », the space a row's page
 * (`isListRow`: a run, a schedule…) reads in, which the switcher does not name; nothing otherwise.
 */
function useBarSpaces(spaces: ReactNode): ReactNode {
  const spanning = useSpansSpaces();
  const { pathname } = useLocation();
  if (spaces) return spaces;
  return spanning && isListRow(routeOf(pathname)) ? <WorkingSpaceName {...BAR_SPACE} /> : null;
}

/** The row's right end: the page's controls, and from `md` the rule that parts them from the bell. */
function BarActions({ children }: { children: ReactNode }) {
  return (
    <ShellHeaderActions>
      <div data-bar-actions className="flex items-center gap-2">
        {children}
      </div>
      <span aria-hidden className="bg-border ml-3 h-5 w-px max-md:hidden" />
    </ShellHeaderActions>
  );
}

export function DetailBar<T extends string = string>({
  icon,
  title,
  titleLead,
  titleHref,
  badge,
  spaces,
  trail,
  actions,
  panelToggle,
  tabs,
}: {
  /**
   * The identity tile of what the title names, left of it: 28 px. A run's title names its number,
   * so its agent's tile is on the agent's crumb instead (`trail`).
   */
  icon?: ReactNode;
  /** The page's one `<h1>`, which closes the trail. */
  title: string;
  /**
   * A name before the title, cut before it. In a narrow header it stands alone, without its title,
   * the page's ancestors, `badge` nor `spaces`: the page says them too. The browser's tab keeps the
   * title alone.
   */
  titleLead?: string;
  /** Where the title leads, when the page shows one state of what it names (a published version). */
  titleHref?: string;
  /** Beside the title: a version, a status. */
  badge?: ReactNode;
  /** The spaces of the resource, after the badge. */
  spaces?: ReactNode;
  /** The page's ancestors in the header trail, outermost first. */
  trail?: readonly BreadcrumbEntry[];
  /**
   * The header's right end, left of the notification bell. The bar lays them out:
   * pass the controls as siblings, in the order links, the page's deed, then the
   * Actions menu, each a `HeaderActionButton` or the menu's own trigger.
   */
  actions?: ReactNode;
  /** The button of the page's side panel, after `actions`. */
  panelToggle?: ReactNode;
  /** The tab bar, on the band's rule; one tab alone draws none. Needs the page's `DetailTabs` above. */
  tabs?: readonly DetailTab<T>[];
}) {
  useBreadcrumb([...(trail ?? []), { label: title, slot: true }]);
  const barSpaces = useBarSpaces(spaces);

  return (
    <>
      <ShellTrailContent>
        {icon}
        <h1
          aria-current="page"
          title={titleLead ? `${titleLead} · ${title}` : title}
          data-title-lead={titleLead ? "" : undefined}
          className={cn(TITLE_CLASS, titleLead && "flex")}
        >
          {titleLead ? (
            <>
              <span className="min-w-0 truncate">{titleLead}</span>
              <span className="max-w-full shrink-0 truncate whitespace-pre @max-3xl/bar:sr-only">
                {` · ${title}`}
              </span>
            </>
          ) : titleHref ? (
            <Link to={titleHref} className="hover:underline focus-visible:underline">
              {title}
            </Link>
          ) : (
            title
          )}
        </h1>
        <div className={cn("contents", titleLead && "@max-3xl/bar:hidden")}>
          {badge}
          {barSpaces}
        </div>
      </ShellTrailContent>
      {(actions || panelToggle) && (
        <BarActions>
          {actions}
          {panelToggle}
        </BarActions>
      )}
      {tabs && tabs.length > 1 && <HeaderTabBar tabs={tabs} />}
    </>
  );
}

/**
 * `DetailBar`'s box while the page's data is on its way, so the real title lands
 * in place: the title when a cached row already names it, blocks otherwise, and
 * a tab strip of `tabCount` blocks.
 */
export function DetailBarSkeleton({
  title,
  titleWidth = "w-44",
  tile = true,
  trail,
  tabCount = 4,
  spaces = false,
  actions = true,
  badges = 0,
  panelToggle,
}: {
  title?: string;
  /** The width class of a title not known yet. */
  titleWidth?: string;
  /** The bar draws a tile before its title (`DetailBar`'s `icon`). */
  tile?: boolean;
  trail?: readonly BreadcrumbEntry[];
  tabCount?: number;
  /** The bar names its resource's spaces (`DetailBar`'s `spaces`), read with it: a block stands for them. */
  spaces?: boolean;
  /**
   * The page draws an action at the bar's end (its deed), or that many controls (a package's
   * page: « Lancer », « Actions »).
   */
  actions?: boolean | number;
  /** The badges beside the title (a run's status, a package's version). */
  badges?: number;
  /** `DetailBar`'s own. */
  panelToggle?: ReactNode;
}) {
  useBreadcrumb([...(trail ?? []), { label: title ?? "", slot: true }]);
  // The space a row's page reads in is known from the listing, so it is drawn, not waited for.
  const barSpaces = useBarSpaces(spaces && <Skeleton className="h-4 w-10 shrink-0" />);
  const deeds = typeof actions === "number" ? actions : Number(actions);

  return (
    <>
      <ShellTrailContent>
        {tile && <Skeleton className="size-7 shrink-0 rounded-md" />}
        {title ? (
          <h1 className={TITLE_CLASS}>{title}</h1>
        ) : (
          <SkeletonLine className={`${titleWidth} ${TITLE_CLASS}`} />
        )}
        {Array.from({ length: badges }, (_, i) => (
          <Skeleton key={i} className="h-5 w-16 shrink-0 rounded-full" />
        ))}
        {barSpaces}
      </ShellTrailContent>
      {(deeds > 0 || panelToggle) && (
        <BarActions>
          {Array.from({ length: deeds }, (_, i) => (
            <DeedSkeleton key={i} className="w-28 max-sm:w-8 @max-xl/bar:w-8" />
          ))}
          {panelToggle}
        </BarActions>
      )}
      {tabCount > 1 && (
        <ShellHeaderTabs>
          <div className="flex h-11 items-center gap-4">
            {Array.from({ length: tabCount }, (_, i) => (
              <Skeleton key={i} className="h-4 w-20" />
            ))}
          </div>
        </ShellHeaderTabs>
      )}
    </>
  );
}
