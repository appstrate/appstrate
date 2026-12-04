// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import type { LibraryPackageItem } from "../hooks/use-library";
import { anySpaceToggleable } from "../lib/audience-spaces";
import { AUDIENCE, type OfferChoice } from "../lib/org-offer-change";
import {
  PackageAudienceDialog,
  type PackageAudienceDialogProps,
} from "./package-audience/audience-dialog";
import { MoveHomeSpaceDialog } from "./package-detail/move-home-space-dialog";

/** Same box for the two rows. */
const ROW_CLASS =
  "border-border flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm";

/**
 * « Qui peut l'utiliser »: the audience of a package (its organization library entry) and
 * « Modifier », which opens the dialog that decides the audience and the spaces it runs in, for a
 * reader who may change the audience (`org_offerable`) or change where it runs (a verdict of
 * `activation` or the share right in its home). Read-only for anyone else while an offer stands,
 * absent otherwise. A package the deployment already activates everywhere takes no offer: its row
 * says so. The dialog's co-editing note hands over to moving the home, which the row opens once
 * the dialog is closed.
 */
export function OrgOfferRow({
  item,
  className,
  beforeActivate,
}: {
  item: LibraryPackageItem;
  className?: string;
} & Pick<PackageAudienceDialogProps, "beforeActivate">) {
  const { t } = useTranslation("settings");
  const [editing, setEditing] = useState(false);
  const [movingHome, setMovingHome] = useState(false);
  const editable = item.org_offerable || anySpaceToggleable(item);
  const defaultActive = item.active_by_default && !item.org_offer;
  if (!defaultActive && !item.org_offer && !editable) return null;
  const choice: OfferChoice = item.org_offer ?? "none";
  return (
    <>
      <div className={cn(ROW_CLASS, className)} data-testid="package-audience-row">
        <div className="min-w-0">
          {defaultActive ? (
            <>
              <p className="font-medium">{t("catalogue.orgOffer.defaultActive")}</p>
              <p className="text-muted-foreground mt-0.5 text-xs">
                {t("catalogue.orgOffer.defaultActiveHelp")}
              </p>
            </>
          ) : (
            <>
              <p>
                <span className="text-muted-foreground">{t("audience.label")} · </span>
                <span className="font-medium">{t(AUDIENCE[choice].label)}</span>
              </p>
              <p className="text-muted-foreground mt-0.5 text-xs">{t(AUDIENCE[choice].help)}</p>
            </>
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
          beforeActivate={beforeActivate}
          onMoveHome={
            item.home_writable
              ? () => {
                  setEditing(false);
                  setMovingHome(true);
                }
              : undefined
          }
          onClose={() => setEditing(false)}
        />
      )}
      {movingHome && (
        <MoveHomeSpaceDialog
          onClose={() => setMovingHome(false)}
          packageId={item.id}
          type={item.type}
          homeSpaceId={item.home_space_id}
        />
      )}
    </>
  );
}
