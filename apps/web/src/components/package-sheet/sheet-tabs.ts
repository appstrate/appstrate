// SPDX-License-Identifier: Apache-2.0

import type { LucideIcon } from "lucide-react";
import { FileText, FolderTree, History, Layers, PencilRuler, Share2 } from "lucide-react";
import type { PackageType } from "@appstrate/core/validation";
import { SHEET_TABS, type SheetTab } from "../../lib/addresses";

/** Each tab's label (an `agents` key) and icon. */
export const SHEET_TAB_LABEL: Record<SheetTab, { labelKey: string; icon: LucideIcon }> = {
  overview: { labelKey: "detail.tabOverview", icon: FileText },
  definition: { labelKey: "detail.overview.definition", icon: PencilRuler },
  files: { labelKey: "detail.overview.explorer", icon: FolderTree },
  versions: { labelKey: "detail.settings.versions", icon: History },
  access: { labelKey: "detail.tabAccess", icon: Share2 },
  "used-by": { labelKey: "packages.usedBy", icon: Layers },
};

/**
 * The tabs a package's sheet draws, in `SHEET_TABS` order. An agent has no « Utilisé par »: no
 * package declares an agent. A system package has no history of its own to browse.
 */
export function sheetTabsOf(type: PackageType, { system }: { system: boolean }): SheetTab[] {
  return SHEET_TABS.filter(
    (tab) => !(tab === "used-by" && type === "agent") && !(tab === "versions" && system),
  );
}
