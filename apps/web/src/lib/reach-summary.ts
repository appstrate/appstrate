// SPDX-License-Identifier: Apache-2.0

/**
 * The one reading of « where does this reach » for the three subjects that carry it (a package's
 * offer to the organization, an OAuth client's access, a connection's sharing): the two axes, the
 * one comparison of a draft with what is stored, and the one summary line with its count.
 */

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

export interface ReachSummary {
  personal: PersonalReach;
  /** `"all"`, or how many team spaces are chosen one by one, the home aside. */
  teams: "all" | number;
}

/**
 * `chosenSpaceIds` are the team spaces chosen one by one; the home is never counted (it is where
 * the subject lives, not somewhere it reaches), nor is a space twice.
 */
export function reachSummary(
  axes: ReachAxes,
  chosenSpaceIds: readonly string[],
  homeSpaceId: string | null,
): ReachSummary {
  const chosen = new Set(chosenSpaceIds);
  if (homeSpaceId) chosen.delete(homeSpaceId);
  return {
    personal: axes.personal_spaces,
    teams: axes.all_team_spaces ? "all" : chosen.size,
  };
}

/**
 * « Tous les espaces », or the personal and team parts joined; `whenEmpty` (the subject's own
 * words for « nowhere beyond home ») when the summary reaches nothing.
 */
export function reachSummaryText(t: TFunction, summary: ReachSummary, whenEmpty: string): string {
  const { personal, teams } = summary;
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
