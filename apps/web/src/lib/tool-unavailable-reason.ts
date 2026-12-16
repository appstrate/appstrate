// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import { formatDateField } from "./format-date";
import type { ToolCatalogEntry } from "./integration-tool-policy";

/** Why a tool is not usable here, drawn under its status or its name; `null` for a usable tool. */
export function unavailableReason(
  tool: Partial<Pick<ToolCatalogEntry, "status" | "block_level">>,
  listedAt: string | null | undefined,
  space: string,
  t: TFunction<string>,
) {
  if (tool.status === "missing") {
    return listedAt
      ? t("agents:packageTools.reason.missingAt", { date: formatDateField(listedAt) })
      : t("agents:packageTools.reason.missing");
  }
  // Only the organization approves: no space can lift the wait.
  if (tool.status === "pending") return t("agents:packageTools.reason.pending");
  if (tool.status === "blocked") {
    // An organization block holds in every space: naming this one would suggest it can lift it.
    return tool.block_level === "organization"
      ? t("agents:packageTools.reason.blockedByOrganization")
      : t("agents:packageTools.reason.blocked", { space });
  }
  return null;
}
