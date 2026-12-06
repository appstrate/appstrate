// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import { spaceLabel } from "./space-label";

type HomeSpace = {
  personal: boolean;
  name: string;
  orphaned_at?: string | null;
  isDefault: boolean;
};

/** The organization owns what lives in its default space. */
export type HomeOwnerKind = "personal" | "organization" | "team";

export function homeOwnerKind(space: { isDefault: boolean; personal: boolean }): HomeOwnerKind {
  if (space.personal) return "personal";
  return space.isDefault ? "organization" : "team";
}

const OWNER_KEYS = {
  organization: { sentence: "packages.owner.org", name: "packages.ownerName.org" },
  team: { sentence: "packages.owner.team", name: "packages.ownerName.team" },
  personal: { sentence: "packages.owner.you", name: "packages.ownerName.you" },
} as const;

/** « Appartient à … »; the namespace is pinned: callers read others first. */
export function packageOwner(space: HomeSpace, t: TFunction): string {
  const kind = homeOwnerKind(space);
  if (kind === "personal" && space.orphaned_at) {
    return t("packages.owner.member", { ns: "settings", space: spaceLabel(space, t) });
  }
  return t(OWNER_KEYS[kind].sentence, { ns: "settings", space: space.name });
}

/** The owner as a name, for a field already labelled « Propriétaire ». */
export function packageOwnerName(space: HomeSpace, t: TFunction): string {
  const kind = homeOwnerKind(space);
  if (kind === "personal" && space.orphaned_at) return spaceLabel(space, t);
  return t(OWNER_KEYS[kind].name, { ns: "settings", space: space.name });
}
