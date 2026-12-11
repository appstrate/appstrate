// SPDX-License-Identifier: Apache-2.0

/**
 * A detail page's identity and controls, drawn in the shell header under the
 * trail: the title with its pill and a line of meta under it, the page's actions
 * at the right end, and the tab bar (`HeaderTabBar` in `detail-tabs.tsx`) on the
 * band's own rule. The trail and the bell stay in the header's first row, as on
 * every other page: the bar publishes the page's trail (its ancestors, then its
 * own title) like any page does.
 *
 * Like every piece of the shell's slots it is a portal, so what it renders keeps
 * the page's context and leaves with the page.
 *
 * In « Tous les espaces » a row's page (`isListRow`: a run, an agent, a schedule, a file…)
 * acts in one space, entered when the row was opened, which the switcher does not name: the
 * meta line starts with it. Out of the mode, or on a page of no space, nothing is added. A page
 * naming the spaces of its resource (`spaces`) opens the line with them instead, in both modes.
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router-dom";
import { BookOpen } from "lucide-react";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { usePageBreadcrumb } from "@/hooks/use-page-breadcrumb";
import { DeedSkeleton, SkeletonLine } from "@/components/skeleton-line";
import type { BreadcrumbEntry } from "@/stores/breadcrumb-store";
import {
  ShellHeaderActions,
  ShellHeaderLead,
  ShellHeaderTabs,
} from "@/components/shell-header-slots";
import { HeaderTabBar, type DetailTab } from "@/components/detail-tabs";
import { useSheetOpens } from "@/hooks/use-sheet-opens";
import { useSheetPath } from "@/hooks/use-scope";
import { useOverviewMode } from "@/hooks/use-overview-mode";
import { routeOf } from "@/lib/route-match";
import { isListRow } from "@/lib/space-lists";
import { WorkingSpaceName } from "@/components/space-name";

/**
 * What opens the meta line: the page's own `spaces` when it names them, else the space a row's
 * page acts in while « Tous les espaces » is on; `separated` when meta follows.
 */
function DetailBarSpace({ spaces, separated }: { spaces?: ReactNode; separated: boolean }) {
  const { on } = useOverviewMode();
  const { pathname } = useLocation();
  if (!spaces && (!on || !isListRow(routeOf(pathname)))) return null;
  return (
    <>
      {spaces ?? <WorkingSpaceName size="sm" className="shrink-0" />}
      {separated && <span aria-hidden>·</span>}
    </>
  );
}

/**
 * A package's id in the small line under the title, with its copy button and a link to the
 * package's sheet in the catalogue, for a reader the sheet opens for (`useSheetOpens`).
 */
export function DetailBarId({ id }: { id: string }) {
  const { t } = useTranslation("common");
  const { opens } = useSheetOpens();
  const to = useSheetPath()(id);
  return (
    <>
      <code className="truncate font-mono">{id}</code>
      <CopyButton value={id} className="desktop-pointer:size-5 shrink-0 [&_svg]:size-3" />
      {opens(id) && (
        <Link
          to={to}
          aria-label={t("detail.viewInCatalogue")}
          title={t("detail.viewInCatalogue")}
          className="text-muted-foreground hover:text-foreground desktop-pointer:size-5 grid size-8 shrink-0 place-items-center rounded-md [&_svg]:size-3"
        >
          <BookOpen aria-hidden />
        </Link>
      )}
    </>
  );
}

export function DetailBar<T extends string = string>({
  icon,
  title,
  badge,
  trail,
  spaces,
  meta,
  actions,
  tabs,
}: {
  /** The identity tile, left of the title. */
  icon?: ReactNode;
  /** The page's one `<h1>`. */
  title: string;
  /** Beside the title: a version, a status. */
  badge?: ReactNode;
  /** The page's ancestors in the header trail, outermost first; the title closes it. */
  trail?: readonly BreadcrumbEntry[];
  /** The spaces of the resource, opening the line under the title in both modes. */
  spaces?: ReactNode;
  /** In the small line under the title. */
  meta?: ReactNode;
  /**
   * The header's right end, left of the notification bell. The bar lays them out:
   * pass the controls as siblings, in the order links, the page's deed, then the
   * Actions menu, each a `HeaderActionButton` or the menu's own trigger.
   */
  actions?: ReactNode;
  /** The tab bar, on the band's rule. Needs the page's `DetailTabs` above. */
  tabs?: readonly DetailTab<T>[];
}) {
  usePageBreadcrumb([...(trail ?? []), { label: title }]);

  return (
    <>
      <ShellHeaderLead>
        <div className="flex min-w-0 items-center gap-3 md:gap-3.5">
          {icon}
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="truncate text-base leading-6 font-semibold md:text-[17px]">{title}</h1>
              {badge}
            </div>
            <div className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs leading-5 md:mt-0.5">
              <DetailBarSpace spaces={spaces} separated={!!meta} />
              {meta}
            </div>
          </div>
        </div>
      </ShellHeaderLead>
      {actions && (
        <ShellHeaderActions>
          <div className="flex items-center gap-2">{actions}</div>
        </ShellHeaderActions>
      )}
      {tabs && <HeaderTabBar tabs={tabs} />}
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
  trail,
  tabCount = 4,
  meta = true,
  spaces = false,
  actions = true,
  split = false,
}: {
  title?: string;
  trail?: readonly BreadcrumbEntry[];
  tabCount?: number;
  /** The page opens its line with its resource's spaces (`DetailBar`'s `spaces`), read with it: a block stands for them. */
  spaces?: boolean;
  /** The page draws a line under its title (a package's id); without it the line's box stays empty. */
  meta?: boolean;
  /** The page draws an action at the bar's end. */
  actions?: boolean;
  split?: boolean;
}) {
  usePageBreadcrumb([...(trail ?? []), ...(title ? [{ label: title }] : [])]);
  const { on } = useOverviewMode();

  return (
    <>
      <ShellHeaderLead>
        <div className="flex min-w-0 items-center gap-3 md:gap-3.5">
          <Skeleton className="size-10 shrink-0 rounded-[10px]" />
          <div className="min-w-0">
            {title ? (
              <h1 className="truncate text-base leading-6 font-semibold md:text-[17px]">{title}</h1>
            ) : (
              <SkeletonLine className="w-44 text-base leading-6 font-semibold md:text-[17px]" />
            )}
            {/* The meta line's own box (`text-xs leading-5`), so it is 20px tall, not the bar's 12;
                the space it opens with is known from the listing, so it is drawn, not waited for. */}
            <div className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs leading-5 md:mt-0.5">
              <DetailBarSpace
                spaces={spaces ? <SkeletonLine className="w-24 text-xs leading-5" /> : undefined}
                separated={meta}
              />
              {meta && <SkeletonLine className="w-32 text-xs leading-5" />}
            </div>
          </div>
        </div>
      </ShellHeaderLead>
      {actions && (
        <ShellHeaderActions>
          <DeedSkeleton className="w-20" split={on && split} />
        </ShellHeaderActions>
      )}
      {tabCount > 0 && (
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
