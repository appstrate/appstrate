// SPDX-License-Identifier: Apache-2.0

/** What the « Outils » tab's table and its review queue both say of a tool. */

import type { TFunction } from "i18next";
import type { BadgeProps } from "@appstrate/ui/components/badge";
import { formatDateField } from "../../lib/format-date";
import type { OrgToolRow, ToolKind } from "../../lib/org-tool-governance";

/** Each group's heading, spelled out so the locale audit sees every key. */
export const TOOL_KIND_LABEL: Record<ToolKind, string> = {
  read: "integrationTools.group.read",
  write: "integrationTools.group.write",
  destructive: "integrationTools.group.destructive",
};

/** A row as the table draws it: with the flag the scopes column reads. */
export type ToolTableRow = OrgToolRow & {
  /** A tool of an OAuth integration agents may call without a declared scope. */
  scopesUnknown: boolean;
};

export interface OrgToolStatusLabel {
  tone: NonNullable<BadgeProps["variant"]>;
  label: string;
  /** Said under it in muted text: who blocked and when, an automatic approval. */
  detail: string | null;
}

/** A tool's ONE status at the organization's level. `nameOf` names a member by id. */
export function orgToolStatusLabel(
  row: Pick<OrgToolRow, "status" | "changed" | "approval" | "block">,
  t: TFunction<string>,
  nameOf: (userId: string) => string | null,
): OrgToolStatusLabel {
  switch (row.status) {
    case "pending":
      return {
        tone: "warning",
        label: t(
          row.changed
            ? "agents:integrationTools.status.changed"
            : "agents:integrationTools.status.new",
        ),
        detail: null,
      };
    case "blocked": {
      const by = row.block?.by ? nameOf(row.block.by) : null;
      const date = row.block ? formatDateField(row.block.at, "date") : null;
      return {
        tone: "failed",
        label: t("agents:integrationTools.status.blocked"),
        detail: by
          ? t("agents:integrationTools.status.blockedBy", { name: by, date })
          : date
            ? t("agents:integrationTools.status.blockedOn", { date })
            : null,
      };
    }
    case "missing":
      return { tone: "pending", label: t("agents:integrationTools.status.missing"), detail: null };
    case "draft":
      return { tone: "outline", label: t("agents:integrationTools.status.draft"), detail: null };
    default:
      return {
        tone: "success",
        label: t("agents:integrationTools.status.available"),
        detail:
          row.approval && row.approval.by === null
            ? t("agents:integrationTools.status.automatic")
            : null,
      };
  }
}
