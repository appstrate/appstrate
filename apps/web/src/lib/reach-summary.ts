// SPDX-License-Identifier: Apache-2.0

/** « Where does this reach » for a package's org offer, an OAuth client's access and a connection's sharing. */

import type { TFunction } from "i18next";
import type { ReachAccess } from "./reach-axes";
import { spaceLabel } from "./space-label";

/**
 * « Tous les espaces d'équipe », or the count of chosen team spaces; `whenEmpty` (the subject's
 * own words for « nowhere beyond home ») when it reaches nothing.
 */
export function reachSummaryText(t: TFunction, access: ReachAccess, whenEmpty: string): string {
  if (access.all_team_spaces) return t("reach.team.all", { ns: "settings" });
  return access.space_ids.length > 0
    ? t("reach.summary.teams", { ns: "settings", count: access.space_ids.length })
    : whenEmpty;
}

/** The « its own alone » mode of a subject with a home: « Studio uniquement », else « Son espace seulement ». */
export function homeOnlyText(t: TFunction, home: Parameters<typeof spaceLabel>[0] | null): string {
  return home
    ? t("reach.mode.ownSpace", { ns: "settings", space: spaceLabel(home, t) })
    : t("reach.summary.homeOnly", { ns: "settings" });
}
