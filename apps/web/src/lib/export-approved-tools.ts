// SPDX-License-Identifier: Apache-2.0

import { toast } from "sonner";
import { parseStringListOfLists } from "@appstrate/core/structured-fields";
import i18n from "../i18n";

/**
 * The export's header: the space-approved tools it selects, an RFC 9651 List of Inner Lists
 * `("<integrationId>" "<tool>")`.
 */
export const APPROVED_TOOLS_HEADER = "Appstrate-Space-Approved-Tools";

/**
 * Warns that the importing space must approve the tools this export relies on; silent without
 * any. A header that does not parse is shown as received, and inner lists that are not
 * `(integrationId tool)` pairs are ignored.
 */
export function warnApprovedTools(header: string | null | undefined): void {
  const raw = header ?? "";
  let list: string;
  try {
    list = parseStringListOfLists(raw)
      .filter((pair) => pair.length === 2)
      .map(([integrationId, tool]) => `${integrationId}:${tool}`)
      .join(", ");
  } catch {
    list = raw;
  }
  if (list.length > 0) {
    toast.warning(i18n.t("common:export.approvedTools", { tools: list }));
  }
}
