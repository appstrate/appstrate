// SPDX-License-Identifier: Apache-2.0

/**
 * « Qui fournit la connexion » of a model configuration: the organization (one connection for
 * every caller, schedules and the default model included) or each member (their own, for
 * themselves only). Each option says what it entails, so choosing it at creation and changing
 * it later read the same.
 */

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
}: {
  value: ProvidedBy;
  onValueChange: (value: ProvidedBy) => void;
  disabled?: boolean;
  /** Namespaces the radio ids. */
  idPrefix: string;
}) {
  const { t } = useTranslation("settings");
  const legend = t("modelConfigs.side.legend");
  return (
    <FieldSet className="gap-3" disabled={disabled}>
      <FieldLegend variant="label" className="mb-0">
        {legend}
      </FieldLegend>
      <RadioGroup
        value={value}
        disabled={disabled}
        aria-label={legend}
        onValueChange={(next) => onValueChange(next as ProvidedBy)}
      >
        {/* Choice cards: the label wraps its field, which draws the card and its checked state. */}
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
