// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import { spaceLabel } from "./space-label";

/** What naming a package's owner reads of its home space (`home_space_id`). */
type HomeSpace = Parameters<typeof spaceLabel>[0] & { isDefault: boolean };

/**
 * Who a home makes a package's owner: a personal space's member, the organization (its default
 * space, where the packages of no team live), or a team.
 */
export type HomeOwnerKind = "personal" | "organization" | "team";

export function homeOwnerKind(space: { isDefault: boolean; personal: boolean }): HomeOwnerKind {
  if (space.personal) return "personal";
  return space.isDefault ? "organization" : "team";
}

/**
 * « Appartient à … »: the reader is told « Vous appartient » for their own personal space, a
 * departed member's is named by its label. The namespace is pinned: callers read others first.
 */
export function packageOwner(space: HomeSpace, t: TFunction): string {
  const kind = homeOwnerKind(space);
  if (kind === "organization") return t("packages.owner.org", { ns: "settings" });
  if (kind === "team") return t("packages.owner.team", { ns: "settings", space: space.name });
  if (!space.orphaned_at) return t("packages.owner.you", { ns: "settings" });
  return t("packages.owner.member", { ns: "settings", space: spaceLabel(space, t) });
}

/** The same owner as a name, for a field already labelled « Propriétaire ». */
export function packageOwnerName(space: HomeSpace, t: TFunction): string {
  const kind = homeOwnerKind(space);
  if (kind === "organization") return t("packages.ownerName.org", { ns: "settings" });
  if (kind === "team") return t("packages.ownerName.team", { ns: "settings", space: space.name });
  if (!space.orphaned_at) return t("packages.ownerName.you", { ns: "settings" });
  return spaceLabel(space, t);
}
