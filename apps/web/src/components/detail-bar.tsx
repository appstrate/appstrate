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
 * The line under the title opens with the package a page is about (`packageId`), then « dans »
 * and its spaces, then the page's other meta. In « Tous les espaces » a row's page (`isListRow`:
 * a run, an agent, a schedule, a file…) reads in its resource's own space (its read space), which
 * the switcher does not name: the line names it. In one space, or on a page of no space,
 * nothing is added. A page naming the spaces of its resource (`spaces`) names them instead, in
 * both modes.
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router-dom";
import { BookOpen, ChevronRight } from "lucide-react";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useBreadcrumb } from "@/stores/breadcrumb-store";
import { DeedSkeleton, SkeletonLine } from "@/components/skeleton-line";
import type { BreadcrumbEntry } from "@/stores/breadcrumb-store";
import {
  ShellHeaderActions,
  ShellHeaderLead,
  ShellHeaderTabs,
} from "@/components/shell-header-slots";
import { SHELL_TITLE_CLASS } from "@/components/shell-page-heading";
import { HeaderTabBar, type DetailTab } from "@/components/detail-tabs";
import { useSheetOpens } from "@/hooks/use-sheet-opens";
import { useSheetPath } from "@/hooks/use-scope";
import { useSpansSpaces } from "@/hooks/use-spans-spaces";
import { routeOf } from "@/lib/route-match";
import { isListRow } from "@/lib/space-lists";
import { WorkingSpaceName } from "@/components/space-name";

/**
 * The space part of the line: the page's own `spaces` when it names them, else the space a row's
 * page acts in while « Tous les espaces » is on; nothing otherwise.
 */
function useLineSpace(spaces: ReactNode): ReactNode {
  const spanning = useSpansSpaces();
  const { pathname } = useLocation();
  if (spaces) return spaces;
  if (spanning && isListRow(routeOf(pathname)))
    return <WorkingSpaceName size="sm" className="shrink-0" />;
  return null;
}

/**
 * The line under the title, in one order: the package's id (`id`), « · dans » and the
 * spaces when both are drawn, then the page's own `meta`. A page with no package opens with its
 * spaces, a dot between them and `meta`.
 */
export function DetailBarLine({
  id,
  spaces,
  meta,
}: {
  /** The package's id (`DetailBarId`), or its block while the page loads. */
  id?: ReactNode;
  spaces?: ReactNode;
  meta?: ReactNode;
}) {
  const { t } = useTranslation("common");
  const space = useLineSpace(spaces);
  return (
    <div className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs leading-5 md:mt-0.5">
      {id}
      {space && id && (
        <>
          <span aria-hidden>·</span>
          <span className="shrink-0">{t("detail.in")}</span>
        </>
      )}
      {space}
      {space && !id && meta && <span aria-hidden>·</span>}
      {meta}
    </div>
  );
}

/**
 * A package's id, then its copy button. For a reader the sheet opens for (`useSheetOpens`) the id
 * is a chip linking to the package's sheet in the catalogue, the copy button beside it and never
 * inside the link; for anyone else, the id as text.
 */
export function DetailBarId({ id }: { id: string }) {
  const { t } = useTranslation("common");
  const { opens } = useSheetOpens();
  const to = useSheetPath()(id);
  return (
    <>
      {opens(id) ? (
        <Link
          to={to}
          aria-label={t("detail.viewInCatalogueOf", { id })}
          title={t("detail.viewInCatalogue")}
          className="bg-muted text-foreground hover:bg-accent focus-visible:ring-ring desktop-pointer:h-6 inline-flex h-11 min-w-0 items-center gap-1 rounded-full border px-2 transition-colors focus-visible:ring-2 focus-visible:outline-none [&_svg]:size-3 [&_svg]:shrink-0"
        >
          <BookOpen aria-hidden />
          <code className="min-w-0 truncate font-mono">{id}</code>
          <ChevronRight aria-hidden className="text-muted-foreground" />
        </Link>
      ) : (
        <code className="truncate font-mono">{id}</code>
      )}
      <CopyButton value={id} className="desktop-pointer:size-5 shrink-0 [&_svg]:size-3" />
    </>
  );
}

export function DetailBar<T extends string = string>({
  icon,
  title,
  badge,
  trail,
  current,
  packageId,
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
  /** What closes the trail when it is not the title (a published version of the package). */
  current?: string;
  /** The package the page is about: its id opens the line under the title (`DetailBarId`). */
  packageId?: string;
  /** The spaces of the resource, on the line under the title in both modes, after the id. */
  spaces?: ReactNode;
  /** In the small line under the title, after the id and the spaces. */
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
  useBreadcrumb([...(trail ?? []), { label: current ?? title }]);

  return (
    <>
      <ShellHeaderLead>
        <div className="flex min-w-0 items-center gap-3 md:gap-3.5">
          {icon}
          <div className="min-w-0 flex-1">
            {/* The pills wrap under the title on a narrow band, never squeeze it. */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <h1 className={SHELL_TITLE_CLASS}>{title}</h1>
              {badge}
            </div>
            <DetailBarLine
              id={packageId && <DetailBarId id={packageId} />}
              spaces={spaces}
              meta={meta}
            />
          </div>
        </div>
      </ShellHeaderLead>
      {actions && (
        <ShellHeaderActions>
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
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
  packageId = false,
  meta = true,
  spaces = false,
  actions = true,
  badges = 0,
  split = false,
}: {
  title?: string;
  trail?: readonly BreadcrumbEntry[];
  tabCount?: number;
  /** The page's line opens with a package's id (`DetailBar`'s `packageId`): a chip-shaped block. */
  packageId?: boolean;
  /** The line names its resource's spaces (`DetailBar`'s `spaces`), read with it: a block stands for them. */
  spaces?: boolean;
  /** The page draws other meta on that line; without any, the line's box stays empty. */
  meta?: boolean;
  /**
   * The page draws an action at the bar's end (its deed), or that many controls (a package's
   * sheet: « Lancer dans… », « Actions »).
   */
  actions?: boolean | number;
  /** The badges beside the title (a package's sheet: its type, version, provenance). */
  badges?: number;
  split?: boolean;
}) {
  useBreadcrumb([...(trail ?? []), ...(title ? [{ label: title }] : [])]);
  const spanning = useSpansSpaces();

  return (
    <>
      <ShellHeaderLead>
        <div className="flex min-w-0 items-center gap-3 md:gap-3.5">
          <Skeleton className="size-10 shrink-0 rounded-[10px]" />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              {title ? (
                <h1 className={SHELL_TITLE_CLASS}>{title}</h1>
              ) : (
                <SkeletonLine className="w-44 text-base leading-6 font-semibold md:text-[17px]" />
              )}
              {badges > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {Array.from({ length: badges }, (_, i) => (
                    <Skeleton key={i} className="h-5 w-16 rounded-full" />
                  ))}
                </div>
              )}
            </div>
            {/* The line's own box (`DetailBarLine`), so it keeps its height; the space a row's page
                acts in is known from the listing, so it is drawn, not waited for. */}
            <DetailBarLine
              id={
                packageId && (
                  <Skeleton className="desktop-pointer:h-6 h-11 w-36 shrink-0 rounded-full" />
                )
              }
              spaces={spaces && <SkeletonLine className="w-24 text-xs leading-5" />}
              meta={meta && <SkeletonLine className="w-32 text-xs leading-5" />}
            />
          </div>
        </div>
      </ShellHeaderLead>
      {actions !== false && actions !== 0 && (
        <ShellHeaderActions>
          {typeof actions === "number" ? (
            <div className="flex flex-wrap items-center gap-2">
              {/* The last control is « Actions », split with the page space picker when `split`. */}
              {Array.from({ length: actions }, (_, i) => (
                <DeedSkeleton
                  key={i}
                  className="w-28"
                  split={spanning && split && i === actions - 1}
                />
              ))}
            </div>
          ) : (
            <DeedSkeleton className="w-20" split={spanning && split} />
          )}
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
