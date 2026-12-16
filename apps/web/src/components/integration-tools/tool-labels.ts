// SPDX-License-Identifier: Apache-2.0

/** What the « Outils » tab's table and its review queue both say of a tool. */

import type { TFunction } from "i18next";
import type { ToolKind } from "@appstrate/core/integration";
import { formatDateField } from "../../lib/format-date";
import type { OrgToolRow } from "../../lib/org-tool-governance";
import { TOOL_STATUS_TONE, toolStatusLabel, type ToolStatusBadge } from "../../lib/tool-status";

/** Each group's heading, spelled out so the locale audit sees every key. */
export const TOOL_KIND_LABEL: Record<ToolKind, string> = {
  read: "integrationTools.group.read",
  write: "integrationTools.group.write",
  destructive: "integrationTools.group.destructive",
};

export type ToolTableRow = OrgToolRow & {
  /** A tool of an OAuth integration agents may call without a declared scope. */
  scopesUnknown: boolean;
};

/**
 * A tool's ONE status at the organization's level, in the words a space and an agent's picker use;
 * under it, what only the organization's view says: who blocked and when, an automatic approval.
 */
export function orgToolStatusLabel(
  row: Pick<OrgToolRow, "status" | "changed" | "approval" | "block">,
  t: TFunction<string>,
  nameOf: (userId: string) => string | null,
): ToolStatusBadge {
  const label = toolStatusLabel(
    { status: row.status, modified: row.changed, block_level: "organization" },
    t,
  );
  const by = row.block?.by ? nameOf(row.block.by) : null;
  const date = row.block ? formatDateField(row.block.at, "date") : null;
  const detail =
    row.status === "blocked" && date
      ? by
        ? t("agents:integrationTools.status.blockedBy", { name: by, date })
        : t("agents:integrationTools.status.blockedOn", { date })
      : row.status === "available" && row.approval?.by === null
        ? t("agents:integrationTools.status.automatic")
        : null;
  return { tone: TOOL_STATUS_TONE[row.status], label, detail };
}
