// SPDX-License-Identifier: Apache-2.0

/**
 * A package sheet's header, in the Organization shell's header as a Studio page's is in the Work
 * shell's (`DetailBar`): the trail « Catalogue / <kind> / <package> » (« Mon assistant » for the
 * reader's, which the catalogue leaves out) and its version, the actions and the tabs. Its id and
 * its owner are the « Aperçu »'s. Its skeleton (`PackageSheetSkeleton`) fills the same slots.
 */

import type { ReactNode } from "react";
import { useLocation, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { PackageType } from "@appstrate/core/validation";
import type { DetailTab } from "../detail-tabs";
import { DetailBar, DetailBarSkeleton } from "../detail-bar";
import { PackageIcon } from "../package-icon";
import { cn } from "@appstrate/ui/cn";
import {
  EditorPanelSkeleton,
  ListTabSkeleton,
  RailPanelBlocks,
  TextSkeleton,
  ToolsTabSkeleton,
} from "../loading-skeletons";
import { SHEET_TABS, type SheetTab } from "../../lib/addresses";
import {
  AGENT_DEFINITION_SECTIONS,
  INTEGRATION_DEFINITION_SECTIONS,
} from "../../lib/settings-section-href";
import { sheetTrail } from "../../lib/catalogue-trail";
import { useAssistantCrumb } from "../../hooks/use-package-list-crumb";
import { useOrgSlug, useSheetPath } from "../../hooks/use-scope";
import { libraryRow, useCatalogueLibrary, type LibraryPackageItem } from "../../hooks/use-library";
import { sheetTabsOf } from "./sheet-tabs";
import { AudienceSkeleton } from "../package-audience/audience-owner";

export function SheetHeader({
  type,
  packageId,
  title,
  icon,
  color,
  version,
  historical,
  assistant,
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
  /** The reader's own: no version, and nobody's but theirs. */
  assistant: boolean;
  tabs: readonly DetailTab<SheetTab>[];
  actions: ReactNode;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const org = useOrgSlug();
  const sheetPath = useSheetPath();
  const assistantCrumb = useAssistantCrumb();
  return (
    <DetailBar
      icon={
        <PackageIcon type={type} id={packageId} name={title} icon={icon} color={color} size="sm" />
      }
      title={title}
      titleHref={historical ? sheetPath(packageId) : undefined}
      trail={assistant ? [assistantCrumb] : sheetTrail({ t, org, type })}
      badge={
        !assistant &&
        (historical ? (
          <HistoricalVersion version={version} />
        ) : (
          version && (
            <Badge variant="secondary" className="shrink-0 font-mono">
              v{version}
            </Badge>
          )
        ))
      }
      actions={actions}
      tabs={tabs}
    />
  );
}

/** A sheet reading a published version: which one, a level under the package, and that it is read-only. */
function HistoricalVersion({ version }: { version?: string | null }) {
  const { t } = useTranslation("agents");
  return (
    <>
      {version && (
        <>
          <span aria-hidden className="text-border shrink-0 text-sm select-none">
            /
          </span>
          <span className="shrink-0 font-mono text-xs font-semibold">v{version}</span>
        </>
      )}
      <Badge variant="secondary" className="shrink-0">
        {t("version.readOnly")}
      </Badge>
    </>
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
        <RailPanelBlocks
          rows={
            1 +
            (type === "integration" ? INTEGRATION_DEFINITION_SECTIONS : AGENT_DEFINITION_SECTIONS)
              .length
          }
        >
          <EditorPanelSkeleton />
        </RailPanelBlocks>
      );
    case "tools":
      return (
        <div className={FRAMED_PANEL}>
          <ToolsTabSkeleton />
        </div>
      );
    case "files":
      return (
        // A short file tree.
        <RailPanelBlocks rows={5}>
          <TextSkeleton lines={5} className="p-6" />
        </RailPanelBlocks>
      );
    case "versions":
      return (
        <div className={cn(FRAMED_PANEL, "min-h-96 p-6")}>
          <TextSkeleton lines={5} />
        </div>
      );
    case "access":
      // Framed like « Définition »: its heading, then the editor's own skeleton.
      return (
        <div className={cn(FRAMED_PANEL, "flex flex-col gap-4 p-6")}>
          <div className="mb-2">
            <Skeleton className="h-7 w-48" />
            <Skeleton className="mt-1.5 h-4 w-80 max-w-full" />
          </div>
          <AudienceSkeleton />
        </div>
      );
    case "used-by":
      return <ListTabSkeleton />;
  }
}

/**
 * The sheet while it loads: in the header, its trail, identity (icon, title, version),
 * « Actions » and tabs; then the panel of the tab the address opens (`#definition`…). `row`, once
 * known, gives the trail and the tabs (`sheetTabsOf`); before, the most tabs it draws.
 */
export function PackageSheetSkeleton({ row }: { row?: LibraryPackageItem }) {
  const { t } = useTranslation(["settings", "common"]);
  const org = useOrgSlug();
  const { hash } = useLocation();
  const assistantCrumb = useAssistantCrumb();
  const type = row?.type;
  const tabs = row ? sheetTabsOf(row) : SHEET_TABS;
  const open = tabs.find((tab) => `#${tab}` === hash) ?? "overview";
  return (
    <div aria-hidden data-testid="package-sheet-skeleton">
      <DetailBarSkeleton
        trail={row?.is_assistant ? [assistantCrumb] : sheetTrail({ t, org, type })}
        tabCount={tabs.length}
        badges={row?.is_assistant ? 0 : 1}
        actions={1}
      />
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
  return <PackageSheetSkeleton row={libraryRow(data, `${scope}/${name}`)} />;
}
