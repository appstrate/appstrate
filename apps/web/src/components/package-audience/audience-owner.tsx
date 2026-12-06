// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { SpaceName, type SpaceListed } from "../space-name";
import { homeOwnerKind } from "../../lib/package-owner";

/** The home as the reader's listing draws it, or by name alone when the listing lacks it. */
export type OwnerSpace = (SpaceListed & { isDefault: boolean }) | { name: string };

const WHO_EDITS = {
  organization: "packages.homeOrg",
  team: "packages.homeTeam",
  personal: "packages.homePersonal",
} as const;

/**
 * The top of « Accès »: the home space owning the package, whose members allowed to edit packages
 * edit, publish, delete and share it (RBAC §6.9). « Changer… » hands over to moving the home. A
 * home known by name alone says nothing of its members.
 */
export function AudienceOwner({
  space,
  onMoveHome,
  onManageMembers,
}: {
  space: OwnerSpace;
  /** Absent for a reader who may not move the home (`home_writable`). */
  onMoveHome?: () => void;
  /** Stands in the home space; absent when the caller cannot enter it. */
  onManageMembers?: () => void;
}) {
  const { t } = useTranslation("settings");
  const listed = "personal" in space ? space : null;
  const kind = listed && homeOwnerKind(listed);
  // An orphaned personal home is somebody else's: the « yours » sentence does not apply.
  const whoEdits = kind && !listed?.orphaned_at ? WHO_EDITS[kind] : null;
  // A personal space takes no other member (`personal_space_has_no_members`).
  const members = kind && kind !== "personal" ? onManageMembers : undefined;
  return (
    <section className="flex flex-col gap-2" data-testid="audience-owner">
      <h3 className="text-sm font-medium">{t("audience.owner.title")}</h3>
      <div className="flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5">
        <div className="flex min-w-0 flex-col gap-1">
          {listed ? (
            <SpaceName space={listed} size="md" />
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
