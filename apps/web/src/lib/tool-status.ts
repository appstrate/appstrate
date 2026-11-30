// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { BadgeProps } from "@appstrate/ui/components/badge";
import type { ToolCatalogEntry } from "./integration-tool-policy";
import { unavailableReason } from "./tool-unavailable-reason";

/** The statuses a reader filters by; a changed definition waits like any pending tool. */
export const TOOL_STATUSES = ["pending", "available", "blocked", "missing"] as const;
export type ToolStatus = (typeof TOOL_STATUSES)[number];

/** Each status as the filter names it, spelled out so the locale audit can see every key. */
export const TOOL_STATUS_FILTER_LABEL: Record<ToolStatus, string> = {
  pending: "agents:packageTools.filter.pending",
  available: "agents:packageTools.filter.available",
  blocked: "agents:packageTools.filter.blocked",
  missing: "agents:packageTools.filter.missing",
};

export interface ToolStatusBadge {
  tone: NonNullable<BadgeProps["variant"]>;
  label: string;
  /** What the label leaves out, drawn under it: the space it holds in, the date it went missing. */
  detail: string | null;
}

/**
 * A tool's status as ONE badge: what waits for a decision, what an approval opened, what a block
 * shuts, what the server stopped listing. `null` for a catalog without a verdict (a draft's tools).
 */
export function toolStatusBadge(
  tool: Partial<Pick<ToolCatalogEntry, "status" | "modified" | "approval_level" | "block_level">>,
  listedAt: string | null | undefined,
  space: string,
  t: TFunction<string>,
): ToolStatusBadge | null {
  if (tool.status === undefined) return null;
  const label = statusLabel(tool, t);
  // The reason names the space or the date; an organization block names neither, as its label.
  const reason =
    tool.status === "available"
      ? tool.approval_level === "space"
        ? t("agents:packageTools.approved", { space })
        : null
      : unavailableReason(tool, listedAt, space, t);
  // Available without an approval: open by the integration's own declaration, nobody's verdict.
  const tone =
    tool.status === "available" && !tool.approval_level ? "outline" : STATUS_TONE[tool.status];
  return { tone, label, detail: reason === label ? null : reason };
}

const STATUS_TONE = {
  pending: "warning",
  available: "success",
  blocked: "failed",
  missing: "pending",
} as const satisfies Record<ToolStatus, ToolStatusBadge["tone"]>;

function statusLabel(
  tool: Partial<Pick<ToolCatalogEntry, "status" | "modified" | "approval_level" | "block_level">>,
  t: TFunction<string>,
): string {
  switch (tool.status) {
    case "pending":
      return t(
        tool.modified ? "agents:packageTools.state.changed" : "agents:packageTools.state.pending",
      );
    case "blocked":
      return t(
        tool.block_level === "organization"
          ? "agents:packageTools.reason.blockedByOrganization"
          : "agents:packageTools.state.blocked",
      );
    case "missing":
      return t("agents:packageTools.state.missing");
    default:
      return t(
        tool.approval_level === "organization"
          ? "agents:packageTools.approvedByOrganization"
          : tool.approval_level === "space"
            ? "agents:packageTools.state.approved"
            : "agents:packageTools.state.available",
      );
  }
}
