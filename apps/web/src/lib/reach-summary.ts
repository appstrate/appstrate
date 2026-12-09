// SPDX-License-Identifier: Apache-2.0

/** « Where does this reach » for a package's org offer, an OAuth client's access and a connection's sharing. */

import type { TFunction } from "i18next";
import type { SubjectAccess } from "./reach-axes";
import { spaceLabel } from "./space-label";

/**
 * « Tous les espaces », or the personal and team parts joined; `whenEmpty` (the subject's own
 * words for « nowhere beyond home ») when it reaches nothing.
 */
export function reachSummaryText(t: TFunction, access: SubjectAccess, whenEmpty: string): string {
  const personal = !!access.all_personal_spaces;
  const teams = access.all_team_spaces ? "all" : access.space_ids.length;
  if (personal && teams === "all") return t("reach.summary.everywhere", { ns: "settings" });
  const parts = [
    personal ? t("reach.summary.personalAll", { ns: "settings" }) : null,
    teams === "all"
      ? t("reach.team.all", { ns: "settings" })
      : teams > 0
        ? t("reach.summary.teams", { ns: "settings", count: teams })
        : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : whenEmpty;
}

/** The « its own alone » mode of a subject with a home: « Studio uniquement », else « Son espace seulement ». */
export function homeOnlyText(t: TFunction, home: Parameters<typeof spaceLabel>[0] | null): string {
  return home
    ? t("reach.mode.ownSpace", { ns: "settings", space: spaceLabel(home, t) })
    : t("reach.summary.homeOnly", { ns: "settings" });
}
