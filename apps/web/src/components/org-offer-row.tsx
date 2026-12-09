// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import type { LibraryPackageItem } from "../hooks/use-library";
import { useUrlModal } from "../hooks/use-url-modal";
import { SkeletonLine } from "./skeleton-line";
import { mayOpenAudience } from "../lib/catalogue-gates";
import { hasOrgAxis } from "../lib/reach-axes";
import { reachSummaryText } from "../lib/reach-summary";
import { ACCESS_PARAM } from "./package-audience/audience-dialog";

/**
 * « Qui peut l'utiliser · <espaces personnels> · <espaces d'équipe> »: the package's audience, with
 * « Modifier » opening « Accès » (`?access=`, the dialog the page's Actions menu mounts) for a
 * reader who may change it (`mayOpenAudience` over the spaces the dialog lists, `audienceSpaces`);
 * read-only for anyone else. The caller decides whether the line stands (`audienceLineShown`).
 */
export function OrgOfferRow({
  item,
  audienceSpaces,
}: {
  item: LibraryPackageItem;
  audienceSpaces: ReadonlySet<string>;
}) {
  const { t } = useTranslation("settings");
  const access = useUrlModal(ACCESS_PARAM);
  const editable = mayOpenAudience(item, audienceSpaces);
  const defaultActive = item.active_by_default && !hasOrgAxis(item.access);
  const summary = reachSummaryText(t, item.access, t("reach.summary.homeOnly"));
  return (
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
            <span className="font-medium">{summary}</span>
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
          onClick={() => access.open(item.id)}
        >
          {t("audience.editAction")}
        </Button>
      )}
    </div>
  );
}

/** {@link OrgOfferRow} while the organization library loads: its frame, one line and the button's height. */
export function OrgOfferRowSkeleton() {
  return (
    <div className="border-border flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm">
      <div className="flex min-h-8 min-w-0 items-center">
        <SkeletonLine className="w-56 text-sm" />
      </div>
    </div>
  );
}
