// SPDX-License-Identifier: Apache-2.0

/**
 * « Qui peut utiliser ce package »: one compact tile per audience, side by side from the dialog's
 * width, stacked below it. The same three tiles for an agent, a skill and an integration.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { FieldLegend, FieldSet } from "@appstrate/ui/components/field";
import { RadioGroup } from "@appstrate/ui/components/radio-group";
import { ChoiceTile } from "../app-ui/choice-tile";
import { AUDIENCE, OFFER_CHOICES, type OfferChoice } from "../../lib/org-offer-change";

export function AudienceOptions({
  value,
  onValueChange,
  disabled,
  unavailable,
}: {
  value: OfferChoice;
  onValueChange: (value: OfferChoice) => void;
  disabled?: boolean;
  /** The audiences that cannot be chosen here, each with the sentence saying why. */
  unavailable?: Partial<Record<OfferChoice, string>>;
}) {
  const { t } = useTranslation("settings");
  const idPrefix = useId();
  return (
    <FieldSet className="@container gap-3" disabled={disabled}>
      {/* The dialog's title already says it: the legend stays for assistive technology only. */}
      <FieldLegend variant="label" className="sr-only">
        {t("audience.label")}
      </FieldLegend>
      <RadioGroup
        value={value}
        disabled={disabled}
        onValueChange={(next) => onValueChange(next as OfferChoice)}
        className="grid-cols-1 gap-2 @2xl:grid-cols-3"
      >
        {OFFER_CHOICES.map((choice) => {
          const { icon, label, description } = AUDIENCE[choice];
          const reason = unavailable?.[choice];
          return (
            <ChoiceTile
              key={choice}
              id={`${idPrefix}-audience-${choice}`}
              value={choice}
              icon={icon}
              title={t(label)}
              description={reason ?? t(description)}
              disabled={reason !== undefined}
              compact
              data-testid={`audience-${choice}`}
            />
          );
        })}
      </RadioGroup>
    </FieldSet>
  );
}
