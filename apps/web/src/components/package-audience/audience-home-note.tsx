// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";

/**
 * Where co-editing happens, under the spaces of « Qui peut utiliser »: membership of the HOME
 * space. A personal home takes no other member (`personal_space_has_no_members`), so the gesture
 * there is to move the PACKAGE (`PUT …/home`).
 */
export function AudienceHomeNote({
  personal,
  onMoveHome,
  onManageMembers,
}: {
  personal: boolean;
  onMoveHome?: () => void;
  /** Stands in the home space; absent when the caller cannot enter it. */
  onManageMembers?: () => void;
}) {
  const { t } = useTranslation("settings");
  if (personal) {
    return (
      <div className="flex flex-col items-start gap-2 border-t pt-3" data-testid="home-personal">
        <p className="text-muted-foreground text-xs">{t("packages.homePersonal")}</p>
        {onMoveHome && (
          <Button type="button" size="sm" variant="outline" onClick={onMoveHome}>
            {t("packages.homePersonalMove")}
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col items-start gap-1 border-t pt-3" data-testid="home-team">
      <p className="text-muted-foreground text-xs">{t("packages.homeTeam")}</p>
      {onManageMembers && (
        <Link
          to="/workspace-settings/members"
          onClick={onManageMembers}
          className="text-xs underline"
        >
          {t("packages.homeManageMembers")}
        </Link>
      )}
    </div>
  );
}
