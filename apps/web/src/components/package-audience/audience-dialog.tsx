// SPDX-License-Identifier: Apache-2.0

/**
 * « Qui peut utiliser « {{name}} » »: the one place the audience of a package is chosen, opened
 * from its availability line (« Modifier ») and by the first activation an organization owner or
 * admin makes of a package nobody uses yet. Narrowing warns before the write; a refusal stays in
 * the dialog; an agent whose integrations reach fewer spaces is followed by « Offrir aussi ».
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { FormModal } from "../form-modal";
import { OrgOfferClosureDialog } from "../org-offer-closure-dialog";
import { useSetOrgOffer, type OrgOfferMode } from "../../hooks/use-library";
import { errorMessage } from "../../lib/mutation-error";
import { initialAudience, offerChangeNarrows, type OfferChoice } from "../../lib/org-offer-change";
import type { OfferWarning } from "../../lib/org-offer-closure";
import { AudienceOptions } from "./audience-options";

/** The activation that opened the dialog: the working space the reader meant to switch it on in. */
export interface AudienceActivation {
  /** The working space is the reader's personal space. */
  personal: boolean;
  /** The space may take the package by itself, without an offer (never a personal space). */
  manual: boolean;
  activateHere: (options?: { onSuccess?: () => void }) => void;
  pending: boolean;
  /** Runs once the working space runs the package. */
  onActivated?: () => void;
}

export function PackageAudienceDialog({
  item,
  activation,
  onClose,
}: {
  item: { id: string; name: string; org_offer: OrgOfferMode | null };
  activation?: AudienceActivation;
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const setOffer = useSetOrgOffer({ errorHandledByCaller: true });
  const name = item.name || item.id;
  const current: OfferChoice = item.org_offer ?? "none";
  const [choice, setChoice] = useState(() => initialAudience(current, activation));
  const [closure, setClosure] = useState<{ mode: OrgOfferMode; warnings: OfferWarning[] } | null>(
    null,
  );

  if (closure) {
    return (
      <OrgOfferClosureDialog warnings={closure.warnings} mode={closure.mode} onClose={onClose} />
    );
  }

  const pending = setOffer.isPending || !!activation?.pending;
  const submit = () => {
    if (choice === "none") {
      if (current === "none") {
        activation?.activateHere({
          onSuccess: () => {
            activation.onActivated?.();
            onClose();
          },
        });
      } else setOffer.mutate({ packageId: item.id, mode: null }, { onSuccess: onClose });
      return;
    }
    setOffer.mutate(
      { packageId: item.id, mode: choice },
      {
        onSuccess: (warnings) => {
          // An offer to the admins does not reach a team space: it still takes the package itself.
          if (activation && !activation.personal && choice === "on_for_admins") {
            activation.activateHere({ onSuccess: activation.onActivated });
          } else activation?.onActivated?.();
          if (warnings.length > 0) setClosure({ mode: choice, warnings });
          else onClose();
        },
      },
    );
  };

  return (
    <FormModal
      onClose={onClose}
      title={t("audience.title", { name })}
      description={t("audience.description")}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      error={setOffer.error ? errorMessage(setOffer.error) : null}
      isPending={pending}
      submitLabel={activation ? t("audience.activate") : t("btn.save", { ns: "common" })}
      submitDisabled={!activation && choice === current}
      submitTestId="audience-submit"
    >
      <AudienceOptions
        value={choice}
        onValueChange={(next) => {
          setOffer.reset();
          setChoice(next);
        }}
        disabled={pending}
        unavailable={
          activation && !activation.manual ? { none: t("audience.none.unavailable") } : undefined
        }
      />
      {offerChangeNarrows(current, choice) && (
        <Alert size="sm" variant="warning">
          <AlertDescription>
            {t(choice === "none" ? "audience.withdrawWarning" : "audience.narrowWarning", {
              name,
            })}
          </AlertDescription>
        </Alert>
      )}
    </FormModal>
  );
}
