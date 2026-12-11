// SPDX-License-Identifier: Apache-2.0

/**
 * A package sheet's header and tabs, drawn in the page: the Organization frame has no shell header
 * to portal them into. Its skeleton (`PackageSheetSkeleton`) draws the same rows.
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ShieldCheck } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { PackageType } from "@appstrate/core/validation";
import { UnderlineTabList, type DetailTab } from "../detail-tabs";
import { PackageIcon } from "../package-icon";
import { SettingsHeading } from "../settings/settings-heading";
import { UnderlineTabsSkeleton } from "../loading-skeletons";
import { HistoricalVersionBadge } from "../package-detail/package-detail-bar";
import { SHEET_TABS, type SheetTab } from "../../lib/addresses";
import { CATALOGUE_TYPE_LABEL_KEY } from "../../lib/catalogue-link";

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
 * The sheet while it loads, row for row: the title row, the tabs, the panel. `tabs` is the count
 * the sheet draws once its type is known (`sheetTabsOf`); before, the most it draws.
 */
export function PackageSheetSkeleton({ tabs = SHEET_TABS.length }: { tabs?: number }) {
  return (
    <div aria-hidden data-testid="package-sheet-skeleton">
      <div className={TITLE_ROW}>
        <div className="flex min-w-0 items-center gap-3">
          <Skeleton className="size-10 shrink-0 rounded-[10px]" />
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-5 w-16 rounded-full" />
        </div>
        <Skeleton className="h-8 w-24" />
      </div>
      <UnderlineTabsSkeleton count={tabs} />
      <div className="flex flex-col gap-4">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-40 w-full" />
      </div>
    </div>
  );
}
