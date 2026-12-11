// SPDX-License-Identifier: Apache-2.0

import type { MenuAction } from "../../lib/menu-action";

/** The groups of the package Actions menu, in the order they are drawn. */
const MENU_GROUPS = ["build", "execution", "export", "administration"] as const;
export type PackageMenuGroup = (typeof MENU_GROUPS)[number];

/** Each group's heading, an `agents` key. */
export const GROUP_LABELS: Record<PackageMenuGroup, string> = {
  build: "detail.actions.agent",
  execution: "detail.actions.execution",
  export: "detail.actions.export",
  administration: "detail.actions.administration",
};

/** A deed of the package menu, in its group. */
export interface PackageMenuEntry extends MenuAction {
  group: PackageMenuGroup;
}

/** The visible entries by group, in menu order; a group with no visible entry is not drawn, and neither is its separator. */
export function menuSections(
  entries: readonly PackageMenuEntry[],
): Array<{ group: PackageMenuGroup; entries: PackageMenuEntry[] }> {
  const visible = entries.filter((entry) => !entry.hidden);
  return MENU_GROUPS.map((group) => ({
    group,
    entries: visible.filter((entry) => entry.group === group),
  })).filter((section) => section.entries.length > 0);
}
