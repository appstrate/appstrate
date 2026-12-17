// SPDX-License-Identifier: Apache-2.0

/**
 * « Qui fournit la connexion »: one tile per side, side by side when the dialog is wide enough,
 * each listing what it serves and what it does not (creation and change).
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Building2, Check, Users, X, type LucideIcon } from "lucide-react";
import { FieldLegend, FieldSet } from "@appstrate/ui/components/field";
import { RadioGroup } from "@appstrate/ui/components/radio-group";
import { ChoiceTile } from "../app-ui/choice-tile";
import type { ModelConfigInfo } from "../../lib/model-configs";

type ProvidedBy = ModelConfigInfo["provided_by"];

const OPTIONS = [
  {
    value: "organization",
    icon: Building2,
    serves: true,
    label: "modelConfigs.side.organization.label",
    description: "modelConfigs.side.organization.description",
    consequences: [
      "modelConfigs.side.organization.unattended",
      "modelConfigs.side.organization.aliases",
    ],
  },
  {
    value: "members",
    icon: Users,
    serves: false,
    label: "modelConfigs.side.members.label",
    description: "modelConfigs.side.members.description",
    consequences: ["modelConfigs.side.members.unattended", "modelConfigs.side.members.aliases"],
  },
] as const satisfies readonly {
  value: ProvidedBy;
  icon: LucideIcon;
  /** Whether this side serves what its consequence lines name. */
  serves: boolean;
  label: string;
  description: string;
  consequences: readonly string[];
}[];

export function ProvidedByOptions({
  value,
  onValueChange,
  disabled,
  legendHidden = false,
}: {
  value: ProvidedBy;
  onValueChange: (value: ProvidedBy) => void;
  disabled?: boolean;
  /** The dialog's title already says it: the legend stays for assistive technology only. */
  legendHidden?: boolean;
}) {
  const { t } = useTranslation("settings");
  const idPrefix = useId();
  return (
    <FieldSet className="@container gap-3" disabled={disabled}>
      <FieldLegend variant="label" className={legendHidden ? "sr-only" : undefined}>
        {t("modelConfigs.side.legend")}
      </FieldLegend>
      <RadioGroup
        value={value}
        disabled={disabled}
        onValueChange={(next) => onValueChange(next as ProvidedBy)}
        className="grid-cols-1 gap-3 @md:grid-cols-2"
      >
        {OPTIONS.map(({ value: side, icon: Icon, serves, label, description, consequences }) => {
          const id = `${idPrefix}-provided-by-${side}`;
          const Mark = serves ? Check : X;
          return (
            <ChoiceTile
              key={side}
              id={id}
              value={side}
              icon={Icon}
              title={t(label)}
              description={t(description)}
            >
              <ul className="flex flex-col gap-1">
                {consequences.map((line) => (
                  <li
                    key={line}
                    className="text-muted-foreground flex items-start gap-1.5 text-xs font-normal"
                  >
                    <Mark
                      aria-hidden="true"
                      className={
                        serves
                          ? "text-success mt-px size-3.5 shrink-0"
                          : "text-muted-foreground/70 mt-px size-3.5 shrink-0"
                      }
                    />
                    {t(line)}
                  </li>
                ))}
              </ul>
            </ChoiceTile>
          );
        })}
      </RadioGroup>
    </FieldSet>
  );
}
