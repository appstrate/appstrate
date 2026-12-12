// SPDX-License-Identifier: Apache-2.0

/**
 * A package sheet's header and tabs, drawn in the page: the Organization frame has no shell header
 * to portal them into. Its skeleton (`PackageSheetSkeleton`) draws the same rows.
 */

import type { ReactNode } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ShieldCheck } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { PackageType } from "@appstrate/core/validation";
import { UnderlineTabList, type DetailTab } from "../detail-tabs";
import { PackageIcon } from "../package-icon";
import { SettingsHeading } from "../settings/settings-heading";
import { cn } from "@appstrate/ui/cn";
import {
  EditorPanelSkeleton,
  ListTabSkeleton,
  TextSkeleton,
  UnderlineTabsSkeleton,
} from "../loading-skeletons";
import { HistoricalVersionBadge } from "../package-detail/package-detail-bar";
import { SHEET_TABS, type SheetTab } from "../../lib/addresses";
import { CATALOGUE_TYPE_LABEL_KEY, catalogueHref, isCatalogueKind } from "../../lib/catalogue-link";
import { CATALOGUE_KIND_TITLE_KEY } from "../../lib/settings-surface";
import { useOrgSlug, useSheetPath } from "../../hooks/use-scope";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { sheetTabsOf } from "./sheet-tabs";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@appstrate/ui/components/breadcrumb";

/** The trail above the title: the kind's list, then the package (a link from one of its versions). */
const TRAIL_ROW = "mb-3 flex h-5 items-center";
/** The title row: `mb-6 min-h-9`, as a settings page's (`PanelTitleBlock`). */
const TITLE_ROW = "mb-6 flex min-h-9 items-center justify-between gap-3 md:gap-4";
/** The tabs, on a rule of their own under the title, as a settings entry's. */
const TAB_RULE = "mb-6 shadow-[inset_0_-1px_0_0_var(--color-border)]";

export function SheetHeader({
  type,
  packageId,
  title,
  icon,
  color,
  version,
  historical,
  system,
  provenance,
  tabs,
  actions,
}: {
  type: PackageType;
  packageId: string;
  title: string;
  icon?: string | null;
  color?: string | null;
  /** The version on screen: the one read, else the live one. */
  version?: string | null;
  historical: boolean;
  system: boolean;
  provenance: string;
  tabs: readonly DetailTab<SheetTab>[];
  actions: ReactNode;
}) {
  const { t } = useTranslation("settings");
  return (
    <>
      <SheetTrail
        type={type}
        packageId={packageId}
        title={title}
        version={historical ? version : null}
      />
      <div className={TITLE_ROW}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {type === "agent" ? (
            <PackageIcon type="agent" id={packageId} name={title} icon={icon} color={color} />
          ) : (
            <PackageIcon type={type} id={packageId} name={title} icon={icon} />
          )}
          <SettingsHeading className="mb-0 min-w-0" title={title} />
          <div className="flex flex-wrap items-center gap-1.5" data-testid="sheet-badges">
            <Badge variant="secondary">{t(CATALOGUE_TYPE_LABEL_KEY[type])}</Badge>
            {historical ? (
              <HistoricalVersionBadge version={version} />
            ) : (
              version && (
                <Badge variant="secondary" className="font-mono">
                  v{version}
                </Badge>
              )
            )}
            <Badge variant="secondary" className="gap-1.5">
              {system && <ShieldCheck className="size-3" aria-hidden />}
              {provenance}
            </Badge>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2" data-testid="sheet-actions">
          {actions}
        </div>
      </div>
      <div className={TAB_RULE}>
        <UnderlineTabList tabs={tabs} />
      </div>
    </>
  );
}

/**
 * The way back to the list the sheet is a row of, as a Studio page's trail (« Agents / … »): the
 * kind's list, then the package, a link on one of its versions, which closes the trail.
 */
function SheetTrail({
  type,
  packageId,
  title,
  version,
}: {
  type: PackageType;
  packageId: string;
  title: string;
  /** The version read, on a version's address. */
  version: string | null | undefined;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const org = useOrgSlug();
  const sheetPath = useSheetPath();
  const kind = isCatalogueKind(type) ? type : null;
  return (
    <Breadcrumb aria-label={t("common:nav.breadcrumb")} className={TRAIL_ROW}>
      <BreadcrumbList className="min-w-0 flex-nowrap gap-1.5 sm:gap-1.5">
        {org && kind && (
          <>
            <BreadcrumbItem className="min-w-0">
              <BreadcrumbLink className="truncate" render={<Link to={catalogueHref(org, kind)} />}>
                {t(CATALOGUE_KIND_TITLE_KEY[kind])}
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator className="text-border shrink-0 select-none">
              /
            </BreadcrumbSeparator>
          </>
        )}
        <BreadcrumbItem className="min-w-0">
          {version ? (
            <BreadcrumbLink className="truncate" render={<Link to={sheetPath(packageId)} />}>
              {title}
            </BreadcrumbLink>
          ) : (
            <BreadcrumbPage className="truncate">{title}</BreadcrumbPage>
          )}
        </BreadcrumbItem>
        {version && (
          <>
            <BreadcrumbSeparator className="text-border shrink-0 select-none">
              /
            </BreadcrumbSeparator>
            <BreadcrumbItem className="min-w-0">
              <BreadcrumbPage className="truncate font-mono">v{version}</BreadcrumbPage>
            </BreadcrumbItem>
          </>
        )}
      </BreadcrumbList>
    </Breadcrumb>
  );
}

/** A framed panel (Définition, Fichiers, Versions), as `DetailTabPanel framed` draws it. */
const FRAMED_PANEL = "bg-card overflow-hidden rounded-lg border";

/** One group of the Aperçu: its title over ruled one-line facts (`PropertyRow`). */
function OverviewGroupBlocks({ rows }: { rows: number }) {
  return (
    <div className="mb-8">
      <div className="mb-3 flex h-5 items-center">
        <Skeleton className="h-3.5 w-28" />
      </div>
      <div className="divide-border divide-y border-t">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex h-10 items-center gap-4">
            <Skeleton className="h-3.5 w-32 shrink-0" />
            <Skeleton className="h-3.5 w-48" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * A framed rail split (`SettingsRailView`, the file explorer): the rail beside the open section,
 * the rail folded under the frame's width as `AgentDetailSplit` folds it.
 */
function RailSplitBlocks({ children }: { children: ReactNode }) {
  return (
    <div className={cn(FRAMED_PANEL, "@container/split")}>
      <div className="grid min-h-[610px] grid-cols-1 @xl/split:grid-cols-[14rem_minmax(0,1fr)]">
        <div className="hidden flex-col gap-2 border-r p-3 @xl/split:flex">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-7 w-full" />
          ))}
        </div>
        <div className="min-w-0">{children}</div>
      </div>
    </div>
  );
}

/** The panel of `tab` while the sheet loads, in its shape (`type` once known). */
function SheetPanelBlocks({ tab, type }: { tab: SheetTab; type: PackageType | undefined }) {
  switch (tab) {
    case "overview":
      return (
        <div>
          <Skeleton className="mb-6 h-4 w-2/3" />
          <OverviewGroupBlocks rows={3} />
          <OverviewGroupBlocks rows={2} />
        </div>
      );
    case "definition":
      // A skill's one form has no rail; an agent's and an integration's sections do.
      return type === "skill" ? (
        <div className={FRAMED_PANEL}>
          <EditorPanelSkeleton />
        </div>
      ) : (
        <RailSplitBlocks>
          <EditorPanelSkeleton />
        </RailSplitBlocks>
      );
    case "files":
      return (
        <RailSplitBlocks>
          <TextSkeleton lines={5} className="p-6" />
        </RailSplitBlocks>
      );
    case "versions":
      return (
        <div className={cn(FRAMED_PANEL, "min-h-96 p-6")}>
          <TextSkeleton lines={5} />
        </div>
      );
    case "used-by":
      return <ListTabSkeleton />;
  }
}

/**
 * The sheet while it loads, row for row: the trail; the title row with the icon, the title, its
 * three badges (type, version, provenance) and its actions (« Lancer dans… » and « Actions » for an
 * agent); the tabs; then the panel of the tab the address opens (`#definition`…). `type` and
 * `system`, once known, give the tabs (`sheetTabsOf`) and the actions; before, the most tabs it
 * draws and « Actions » alone.
 */
export function PackageSheetSkeleton({
  type,
  system = false,
}: {
  type?: PackageType;
  system?: boolean;
}) {
  const { hash } = useLocation();
  const tabs = type ? sheetTabsOf(type, { system }) : SHEET_TABS;
  const open = tabs.find((tab) => `#${tab}` === hash) ?? "overview";
  return (
    <div aria-hidden data-testid="package-sheet-skeleton">
      <div className={TRAIL_ROW}>
        <Skeleton className="h-3.5 w-40" />
      </div>
      <div className={TITLE_ROW}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <Skeleton className="size-10 shrink-0 rounded-[10px]" />
          <Skeleton className="h-6 w-48" />
          <div className="flex items-center gap-1.5">
            <Skeleton className="h-5 w-16 rounded-full" />
            <Skeleton className="h-5 w-12 rounded-full" />
            <Skeleton className="h-5 w-24 rounded-full" />
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {type === "agent" && <Skeleton className="h-8 w-32" />}
          <Skeleton className="h-8 w-28" />
        </div>
      </div>
      <UnderlineTabsSkeleton count={tabs.length} />
      <SheetPanelBlocks tab={open} type={type} />
    </div>
  );
}

/**
 * The sheet's route skeleton: the address names no type, the organization library does once it
 * is read (the page reads it first, under the same key), so the skeleton draws its tabs and
 * actions as soon as it knows them.
 */
export function PackageSheetAddressSkeleton() {
  const { scope, name } = useParams<{ scope: string; name: string }>();
  const { data } = useCatalogueLibrary();
  const row = libraryRow(data, `${scope}/${name}`);
  return <PackageSheetSkeleton type={row?.type} system={row?.source === "system"} />;
}
