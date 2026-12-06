// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { SpaceTile, type SpaceListed } from "../space-name";
import { homeOwnerKind, packageOwnerName } from "../../lib/package-owner";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";

/** The home as the reader's listing draws it, or by name alone when the listing lacks it. */
export type OwnerSpace =
  (SpaceListed & { isDefault: boolean; access: "member" | "none" }) | { name: string };

const WHO_EDITS = {
  organization: "packages.homeOrg",
  team: "packages.homeTeam",
  personal: "packages.homePersonal",
} as const;

/**
 * The top of « Accès »: the owner, named as the move dialog names it (the default space is the
 * organization, `packageOwnerName`); editing and publishing it follow the
 * home's write grant. « Changer… » hands over to moving the home. A home known by name alone says
 * nothing of its members.
 */
export function AudienceOwner({
  space,
  onMoveHome,
  onManageMembers,
}: {
  space: OwnerSpace;
  /** Passed by the caller only for a reader who may move the home. */
  onMoveHome?: () => void;
  /** Stands in the home space; absent when the caller cannot enter it. */
  onManageMembers?: () => void;
}) {
  const { t } = useTranslation("settings");
  const listed = "personal" in space ? space : null;
  const kind = listed && homeOwnerKind(listed);
  // A personal home that is not the reader's own gets no sentence: « yours » would be false.
  const whoEdits =
    kind && (kind !== "personal" || isOwnPersonalSpace(listed)) ? WHO_EDITS[kind] : null;
  // A personal space takes no other member (`personal_space_has_no_members`).
  const members = kind && kind !== "personal" ? onManageMembers : undefined;
  return (
    <section className="flex flex-col gap-2" data-testid="audience-owner">
      <h3 className="text-sm font-medium">{t("audience.owner.title")}</h3>
      <div className="flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5">
        <div className="flex min-w-0 flex-col gap-1">
          {listed ? (
            <span className="flex min-w-0 items-center gap-2.5 text-sm">
              <SpaceTile space={listed} size="md" />
              <span className="truncate">{packageOwnerName(listed, t)}</span>
            </span>
          ) : (
            <span className="truncate text-sm">{space.name}</span>
          )}
          {whoEdits && <p className="text-muted-foreground text-xs">{t(whoEdits)}</p>}
          {members && (
            <Link
              to="/workspace-settings/members"
              onClick={members}
              className="self-start text-xs underline"
            >
              {t("packages.homeManageMembers")}
            </Link>
          )}
        </div>
        {onMoveHome && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="shrink-0"
            onClick={onMoveHome}
          >
            {t("audience.owner.change")}
          </Button>
        )}
      </div>
    </section>
  );
}
