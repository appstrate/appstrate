// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import type { LibraryPackageItem } from "../hooks/use-library";
import { useSpaces } from "../hooks/use-spaces";
import { mayOpenAudience } from "../lib/catalogue-gates";
import { NO_OFFER, PERSONAL_SPACES_KEYS, placedTeamSpaces } from "../lib/org-offer-change";
import { teamSpacePredicate } from "../lib/team-spaces";
import { PackageAudienceDialog } from "./package-audience/audience-dialog";

/**
 * « Qui peut l'utiliser · <espaces personnels> · <espaces d'équipe> »: the package's audience, with
 * « Modifier » opening « Accès » for a reader who may change it (`mayOpenAudience`); read-only for
 * anyone else while an offer stands, absent otherwise.
 */
export function OrgOfferRow({ item }: { item: LibraryPackageItem }) {
  const { t } = useTranslation("settings");
  const [editing, setEditing] = useState(false);
  const listing = useSpaces();
  const editable = mayOpenAudience(item);
  const defaultActive = item.active_by_default && !item.org_offer;
  if (!defaultActive && !item.org_offer && !editable) return null;
  const offer = item.org_offer ?? NO_OFFER;
  const isTeamSpace = teamSpacePredicate(listing.data);
  return (
    <>
      <div
        className="border-border flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm"
        data-testid="package-audience-row"
      >
        <div className="min-w-0">
          {defaultActive ? (
            <>
              <p className="font-medium">{t("catalogue.orgOffer.defaultActive")}</p>
              <p className="text-muted-foreground mt-0.5 text-xs">
                {t("catalogue.orgOffer.defaultActiveHelp")}
              </p>
            </>
          ) : (
            <p>
              <span className="text-muted-foreground">{t("audience.label")} · </span>
              <span className="font-medium">
                {t(PERSONAL_SPACES_KEYS[offer.personal_spaces].label)} ·{" "}
                {offer.all_team_spaces
                  ? t("teamSpaces.all")
                  : t("audience.teams.count", {
                      count: placedTeamSpaces(item.placements, isTeamSpace),
                    })}
              </span>
            </p>
          )}
        </div>
        {editable && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="shrink-0"
            aria-label={t("audience.edit", { package: item.name || item.id })}
            onClick={() => setEditing(true)}
          >
            {t("audience.editAction")}
          </Button>
        )}
      </div>
      {editing && (
        <PackageAudienceDialog
          item={item}
          mayMoveHome={item.home_writable}
          onClose={() => setEditing(false)}
        />
      )}
    </>
  );
}
