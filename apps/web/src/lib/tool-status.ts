// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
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

/** The `Badge` variants a tool's status is drawn with. */
export type ToolStatusTone = "warning" | "success" | "outline" | "failed" | "pending";

export interface ToolStatusBadge {
  tone: ToolStatusTone;
  label: string;
  /** The full sentence behind the label (the space it holds in, the date it went missing). */
  detail: string;
}

/**
 * A tool's status as ONE badge: what waits for a decision, what an approval opened, what a block
 * shuts, what the server stopped listing. `null` for a catalog without a verdict (a draft's tools).
 */
export function toolStatusBadge(
  tool: Partial<
    Pick<ToolCatalogEntry, "status" | "modified" | "approval_level" | "block_level" | "origin">
  >,
  listedAt: string | null | undefined,
  space: string,
  t: TFunction<string>,
): ToolStatusBadge | null {
  if (tool.status === undefined) return null;
  const reason = unavailableReason(tool, listedAt, space, t);
  switch (tool.status) {
    case "pending":
      return {
        tone: "warning",
        label: t(
          tool.modified ? "agents:packageTools.state.changed" : "agents:packageTools.state.pending",
        ),
        detail: reason ?? "",
      };
    case "blocked":
      return {
        tone: "failed",
        label:
          tool.block_level === "organization"
            ? t("agents:packageTools.reason.blockedByOrganization")
            : t("agents:packageTools.state.blocked"),
        detail: reason ?? "",
      };
    case "missing":
      return {
        tone: "pending",
        label: t("agents:packageTools.state.missing"),
        detail: reason ?? "",
      };
    case "available":
      if (tool.approval_level === "organization") {
        const label = t("agents:packageTools.approvedByOrganization");
        return { tone: "success", label, detail: label };
      }
      if (tool.approval_level === "space") {
        return {
          tone: "success",
          label: t("agents:packageTools.state.approved"),
          detail: t("agents:packageTools.approved", { space }),
        };
      }
      return {
        tone: "outline",
        label: t("agents:packageTools.state.available"),
        detail: t(
          tool.origin === "listed"
            ? "agents:packageTools.state.availableListed"
            : "agents:packageTools.state.availableDeclared",
        ),
      };
  }
}
