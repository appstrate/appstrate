// SPDX-License-Identifier: Apache-2.0

import type { LucideIcon } from "lucide-react";
import { FileText, FolderTree, History, Layers, PencilRuler, Share2, Wrench } from "lucide-react";
import type { LibraryPackageItem } from "../../hooks/use-library";
import { SHEET_TABS, type SheetTab } from "../../lib/addresses";

/** Each tab's label (an `agents` key) and icon. */
export const SHEET_TAB_LABEL: Record<SheetTab, { labelKey: string; icon: LucideIcon }> = {
  overview: { labelKey: "detail.tabOverview", icon: FileText },
  definition: { labelKey: "detail.overview.definition", icon: PencilRuler },
  tools: { labelKey: "integrationEditor.tabTools", icon: Wrench },
  files: { labelKey: "detail.overview.explorer", icon: FolderTree },
  versions: { labelKey: "detail.settings.versions", icon: History },
  access: { labelKey: "detail.tabAccess", icon: Share2 },
  "used-by": { labelKey: "packages.usedBy", icon: Layers },
};

/**
 * The tabs a package's sheet draws, in `SHEET_TABS` order. Only an integration has « Outils »: the
 * tools its server or its catalog exposes. An agent has no « Utilisé par »: no package declares an
 * agent. A system package has no history of its own to browse. The reader's assistant has no version
 * and goes to nobody else.
 */
export function sheetTabsOf({
  type,
  source,
  is_assistant: assistant,
}: Pick<LibraryPackageItem, "type" | "source" | "is_assistant">): SheetTab[] {
  return SHEET_TABS.filter(
    (tab) =>
      !(tab === "tools" && type !== "integration") &&
      !(tab === "used-by" && type === "agent") &&
      !(tab === "versions" && (source === "system" || assistant)) &&
      !(tab === "access" && assistant),
  );
}
