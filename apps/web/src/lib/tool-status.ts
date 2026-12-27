// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { BadgeProps } from "@appstrate/ui/components/badge";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "./list-params";
import type { ToolCatalogEntry } from "./integration-tool-policy";
import { unavailableReason } from "./tool-unavailable-reason";

/**
 * The statuses a reader filters by; a changed definition waits like any pending tool. `draft`: a
 * tool only the draft declares, read by its writer on the sheet, never in a space's catalog. The
 * two `*_only`: a tool of the platform the agent whose tools are picked would go without.
 */
const TOOL_STATUSES = [
  "pending",
  "available",
  "personal_space_only",
  "assistant_only",
  "blocked",
  "missing",
  "draft",
] as const;
export type ToolStatus = (typeof TOOL_STATUSES)[number];

/** Each status as the filter names it, spelled out so the locale audit can see every key. */
const TOOL_STATUS_FILTER_LABEL: Record<ToolStatus, string> = {
  pending: "agents:packageTools.filter.pending",
  available: "agents:packageTools.filter.available",
  personal_space_only: "agents:packageTools.state.personalSpaceOnly",
  assistant_only: "agents:packageTools.state.assistantOnly",
  blocked: "agents:packageTools.filter.blocked",
  missing: "agents:packageTools.filter.missing",
  draft: "agents:packageTools.filter.draft",
};

/** What a status says of a tool; `status` absent: a catalog without a verdict. */
export type ToolVerdict = Partial<Pick<ToolCatalogEntry, "modified" | "block_level">> & {
  status?: ToolStatus;
};

export interface ToolStatusBadge {
  tone: NonNullable<BadgeProps["variant"]>;
  label: string;
  /** What the label leaves out, drawn under it: the space a block holds in, the date it went missing. */
  detail: string | null;
}

/**
 * A tool's status as ONE badge: what waits for the organization's decision, what is usable, what a block
 * shuts, what the server stopped listing. `null` for a catalog without a verdict.
 */
export function toolStatusBadge(
  tool: ToolVerdict,
  listedAt: string | null | undefined,
  space: string,
  t: TFunction<string>,
): ToolStatusBadge | null {
  if (tool.status === undefined) return null;
  const label = toolStatusLabel({ ...tool, status: tool.status }, t);
  // The reason names the space or the date; an organization block names neither, as its label.
  const reason = unavailableReason(tool, listedAt, space, t);
  return { tone: TOOL_STATUS_TONE[tool.status], label, detail: reason === label ? null : reason };
}

export const TOOL_STATUS_TONE = {
  pending: "warning",
  available: "success",
  personal_space_only: "pending",
  assistant_only: "pending",
  blocked: "failed",
  missing: "pending",
  draft: "outline",
} as const satisfies Record<ToolStatus, ToolStatusBadge["tone"]>;

/** The one word of a status, the same on the sheet, in a space and in an agent's picker. */
export function toolStatusLabel(
  tool: ToolVerdict & { status: ToolStatus },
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
    case "personal_space_only":
      return t("agents:packageTools.state.personalSpaceOnly");
    case "assistant_only":
      return t("agents:packageTools.state.assistantOnly");
    case "missing":
      return t("agents:packageTools.state.missing");
    case "draft":
      return t("agents:packageTools.state.draft");
    default:
      return t("agents:packageTools.state.available");
  }
}

/** The auths some tool requires a scope of, in the catalog's order. */
export function scopedAuthKeys(
  tools: readonly { permissions?: Readonly<Record<string, readonly string[]>> }[],
): string[] {
  return [
    ...new Set(
      tools.flatMap((tool) =>
        Object.entries(tool.permissions ?? {})
          .filter(([, scopes]) => scopes.length > 0)
          .map(([auth]) => auth),
      ),
    ),
  ];
}

/**
 * The status filter of a tool list, offered when its tools hold more than one status, each option
 * counted: the statuses present, the ones picked, and the filter.
 */
export function toolStatusFilter(
  tools: readonly { status?: ToolStatus }[],
  list: ListState,
  t: TFunction<string>,
): { present: ToolStatus[]; values: ToolStatus[]; filters: FilterSpec[] } {
  const counts = new Map<ToolStatus, number>();
  for (const tool of tools) {
    if (tool.status) counts.set(tool.status, (counts.get(tool.status) ?? 0) + 1);
  }
  const present = TOOL_STATUSES.filter((status) => counts.has(status));
  const values = list.values("status", present);
  const options = present.map((status) => ({
    value: status,
    label: t("agents:packageTools.statusOption", {
      label: t(TOOL_STATUS_FILTER_LABEL[status]),
      count: counts.get(status) ?? 0,
    }),
  }));
  return {
    present,
    values,
    filters:
      present.length > 1
        ? [
            {
              id: "status",
              label: t("agents:packageTools.status"),
              values,
              options,
              onChange: list.setValues("status"),
            },
          ]
        : [],
  };
}
