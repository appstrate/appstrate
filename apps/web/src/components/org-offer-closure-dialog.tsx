// SPDX-License-Identifier: Apache-2.0

/**
 * Offering an agent to the organization names the integrations it declares that the
 * organization does not offer: a personal space cannot switch them on, so the agent would be
 * offered and unable to use them. Offer them too, each reaching at least where the agent does
 * (`widenOffer`: its own offer is replaced, so never narrowed on either axis), or later.
 */

import { PendingButton } from "@/components/app-ui/pending-button";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { Modal } from "./modal";
import { ClosureList } from "./closure-list";
import { useCatalogueLibrary, useOfferOrgClosure, type OrgOffer } from "../hooks/use-library";
import { offerClosureEntries, type OfferWarning } from "../lib/org-offer-closure";
import { widenOffer } from "../lib/org-offer-change";

export function OrgOfferClosureDialog({
  warnings,
  offer,
  onClose,
}: {
  warnings: readonly OfferWarning[];
  offer: OrgOffer;
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings"]);
  const library = useCatalogueLibrary();
  const offerAll = useOfferOrgClosure();
  const entries = offerClosureEntries(warnings, library.data?.packages.integration ?? []);

  return (
    <Modal
      onClose={onClose}
      preventClose={offerAll.isPending}
      title={t("catalogue.orgOffer.closureTitle")}
      description={t("catalogue.orgOffer.closureBody")}
      actions={
        <>
          <Button variant="outline" onClick={onClose} disabled={offerAll.isPending}>
            {t("catalogue.orgOffer.closureLater")}
          </Button>
          <PendingButton
            pending={offerAll.isPending}
            onClick={() =>
              offerAll.mutate(
                entries.map((entry) => ({
                  packageId: entry.id,
                  access: { ...widenOffer(entry.offer, offer), space_ids: entry.spaceIds },
                })),
                { onSuccess: onClose },
              )
            }
          >
            {t("catalogue.orgOffer.closureOfferAlso")}
          </PendingButton>
        </>
      }
    >
      <ClosureList
        entries={entries.map((entry) => ({
          id: entry.id,
          name: entry.name,
          note: entry.required ? t("catalogue.orgOffer.closureRequired") : undefined,
        }))}
      />
    </Modal>
  );
}
