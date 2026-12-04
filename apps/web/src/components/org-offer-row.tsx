// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import type { OrgOfferMode } from "../hooks/use-library";
import { AUDIENCE_LABEL_KEY, type OfferChoice } from "../lib/org-offer-change";
import { PackageAudienceDialog } from "./package-audience/audience-dialog";

/** Same box for the two rows. */
const ROW_CLASS =
  "border-border flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm";

/** One sentence under the audience, saying where the package runs because of it. */
const AUDIENCE_HELP_KEY: Record<OfferChoice, string> = {
  none: "audience.none.help",
  on_for_admins: "audience.admins.help",
  on_by_default: "audience.organization.help",
};

/**
 * « Qui peut l'utiliser »: the audience of a package and, for a reader who may change it
 * (`org_offerable`), « Modifier », which opens the audience dialog. Read-only for anyone else
 * while an offer stands, absent otherwise. A package the deployment already activates everywhere
 * takes no offer: a plain row says so.
 */
export function OrgOfferRow({
  item,
  className,
}: {
  item: {
    id: string;
    name: string;
    org_offer: OrgOfferMode | null;
    org_offerable: boolean;
    active_by_default: boolean;
  };
  className?: string;
}) {
  const { t } = useTranslation("settings");
  const [editing, setEditing] = useState(false);
  if (item.active_by_default && !item.org_offer) {
    return (
      <div className={cn(ROW_CLASS, className)}>
        <div className="min-w-0">
          <p className="font-medium">{t("catalogue.orgOffer.defaultActive")}</p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {t("catalogue.orgOffer.defaultActiveHelp")}
          </p>
        </div>
      </div>
    );
  }
  if (!item.org_offer && !item.org_offerable) return null;
  const choice: OfferChoice = item.org_offer ?? "none";
  return (
    <>
      <div className={cn(ROW_CLASS, className)} data-testid="package-audience-row">
        <div className="min-w-0">
          <p>
            <span className="text-muted-foreground">{t("audience.label")} · </span>
            <span className="font-medium">{t(AUDIENCE_LABEL_KEY[choice])}</span>
          </p>
          <p className="text-muted-foreground mt-0.5 text-xs">{t(AUDIENCE_HELP_KEY[choice])}</p>
        </div>
        {item.org_offerable && (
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
      {editing && <PackageAudienceDialog item={item} onClose={() => setEditing(false)} />}
    </>
  );
}
