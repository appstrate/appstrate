// SPDX-License-Identifier: Apache-2.0

/** « Where does this reach » for a package's org offer, an OAuth client's access and a connection's sharing. */

import type { TFunction } from "i18next";

export type PersonalReach = "none" | "admins" | "all";

/** The axes every subject has; a subject without a personal axis keeps `"none"`. */
export interface ReachAxes {
  personal_spaces: PersonalReach;
  all_team_spaces: boolean;
}

/** Whether a draft's axes are the stored ones. */
export function sameAxes(a: ReachAxes, b: ReachAxes): boolean {
  return a.personal_spaces === b.personal_spaces && a.all_team_spaces === b.all_team_spaces;
}

/**
 * « Tous les espaces », or the personal and team parts joined; `whenEmpty` (the subject's own
 * words for « nowhere beyond home ») when it reaches nothing. The home and repeats among
 * `chosenSpaceIds` are not counted.
 */
export function reachSummaryText(
  t: TFunction,
  axes: ReachAxes,
  chosenSpaceIds: readonly string[],
  homeSpaceId: string | null,
  whenEmpty: string,
): string {
  const { personal_spaces: personal } = axes;
  const chosen = new Set(chosenSpaceIds);
  if (homeSpaceId) chosen.delete(homeSpaceId);
  const teams = axes.all_team_spaces ? "all" : chosen.size;
  if (personal === "all" && teams === "all")
    return t("reach.summary.everywhere", { ns: "settings" });
  const parts = [
    personal === "admins" ? t("reach.summary.personalAdmins", { ns: "settings" }) : null,
    personal === "all" ? t("reach.summary.personalAll", { ns: "settings" }) : null,
    teams === "all"
      ? t("reach.team.all", { ns: "settings" })
      : teams > 0
        ? t("reach.summary.teams", { ns: "settings", count: teams })
        : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : whenEmpty;
}
