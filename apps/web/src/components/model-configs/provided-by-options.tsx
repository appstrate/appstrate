// SPDX-License-Identifier: Apache-2.0

/** « Qui fournit la connexion »: one card per side, saying what it entails (creation and change). */

import { useTranslation } from "react-i18next";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from "@appstrate/ui/components/field";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import type { ModelConfigInfo } from "../../lib/model-configs";

type ProvidedBy = ModelConfigInfo["provided_by"];

const OPTIONS: readonly { value: ProvidedBy; label: string; description: string }[] = [
  {
    value: "organization",
    label: "modelConfigs.side.organization.label",
    description: "modelConfigs.side.organization.description",
  },
  {
    value: "members",
    label: "modelConfigs.side.members.label",
    description: "modelConfigs.side.members.description",
  },
];

export function ProvidedByOptions({
  value,
  onValueChange,
  disabled,
  idPrefix,
  legendHidden = false,
}: {
  value: ProvidedBy;
  onValueChange: (value: ProvidedBy) => void;
  disabled?: boolean;
  /** Namespaces the radio ids. */
  idPrefix: string;
  /** The dialog's title already says it: the legend stays for assistive technology only. */
  legendHidden?: boolean;
}) {
  const { t } = useTranslation("settings");
  return (
    <FieldSet className="gap-3" disabled={disabled}>
      <FieldLegend variant="label" className={legendHidden ? "sr-only" : "mb-0"}>
        {t("modelConfigs.side.legend")}
      </FieldLegend>
      <RadioGroup
        value={value}
        disabled={disabled}
        onValueChange={(next) => onValueChange(next as ProvidedBy)}
      >
        {OPTIONS.map((option) => (
          <FieldLabel key={option.value} htmlFor={`${idPrefix}-provided-by-${option.value}`}>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldTitle className="text-foreground">{t(option.label)}</FieldTitle>
                <FieldDescription>{t(option.description)}</FieldDescription>
              </FieldContent>
              <RadioGroupItem
                value={option.value}
                id={`${idPrefix}-provided-by-${option.value}`}
                className="mt-0.5 shrink-0"
              />
            </Field>
          </FieldLabel>
        ))}
      </RadioGroup>
    </FieldSet>
  );
}
