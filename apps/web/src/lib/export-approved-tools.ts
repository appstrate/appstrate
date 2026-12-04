// SPDX-License-Identifier: Apache-2.0

import { toast } from "sonner";
import { parseStringListOfLists } from "@appstrate/core/structured-fields";
import i18n from "../i18n";

/**
 * The export's header: the space-approved tools it selects, an RFC 9651 List of Inner Lists
 * `("<integrationId>" "<tool>")`.
 */
export const APPROVED_TOOLS_HEADER = "Appstrate-Space-Approved-Tools";

/** Warns that the importing space must approve the tools this export relies on; silent without any. */
export function warnApprovedTools(header: string | null | undefined): void {
  const tools = parseStringListOfLists(header ?? "");
  if (tools.length > 0) {
    const list = tools.map(([integrationId, tool]) => `${integrationId}:${tool}`).join(", ");
    toast.warning(i18n.t("common:export.approvedTools", { tools: list }));
  }
}
