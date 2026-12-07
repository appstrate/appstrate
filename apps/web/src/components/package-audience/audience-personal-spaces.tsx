// SPDX-License-Identifier: Apache-2.0

// « Dans les espaces personnels »: which personal spaces the offer reaches, as a radio group.

import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { PackageType } from "@appstrate/core/validation";
import { cn } from "@appstrate/ui/cn";
import { Label } from "@appstrate/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { toggleVariants } from "@appstrate/ui/components/toggle";
import {
  PERSONAL_SPACES,
  PERSONAL_SPACES_KEYS,
  type PersonalSpacesChoice,
} from "../../lib/org-offer-change";

export function AudiencePersonalSpaces({
  value,
  onValueChange,
  disabled,
  type,
  noneRefusal,
}: {
  value: PersonalSpacesChoice;
  onValueChange: (value: PersonalSpacesChoice) => void;
  disabled?: boolean;
  /** The package's type: the help agrees in gender with it. */
  type: PackageType;
  /**
   * Why « Personne » cannot serve (an activation from a personal space needs the offer); disables
   * it.
   */
  noneRefusal?: string;
}) {
  const { t } = useTranslation("settings");
  const labelId = useId();
  const helpId = useId();
  const reasonId = useId();
  const keys = PERSONAL_SPACES_KEYS[value];
  return (
    <section className="flex flex-col gap-2">
      <h3 id={labelId} className="text-sm font-medium">
        {t("audience.personal.title")}
      </h3>
      <RadioGroup
        aria-labelledby={labelId}
        aria-describedby={noneRefusal ? `${helpId} ${reasonId}` : helpId}
        className="grid grid-cols-3 gap-1"
        value={value}
        onValueChange={(next) => onValueChange(next as PersonalSpacesChoice)}
        disabled={disabled}
      >
        {PERSONAL_SPACES.map((choice) => {
          const blocked = !!noneRefusal && choice === "none";
          return (
            <Label key={choice} className={blocked ? "cursor-not-allowed" : "cursor-pointer"}>
              <RadioGroupItem
                value={choice}
                disabled={blocked}
                aria-describedby={blocked ? reasonId : undefined}
                data-testid={`audience-personal-${choice}`}
                className="peer sr-only"
              />
              <span
                className={cn(
                  toggleVariants({ variant: "outline" }),
                  "peer-focus-visible:ring-ring peer-data-checked:bg-accent peer-data-checked:text-accent-foreground w-full peer-focus-visible:ring-2 peer-focus-visible:ring-offset-2 peer-disabled:opacity-50",
                )}
              >
                {t(PERSONAL_SPACES_KEYS[choice].label)}
              </span>
            </Label>
          );
        })}
      </RadioGroup>
      <p id={helpId} className="text-muted-foreground text-xs">
        {t(keys.help, { context: type })}
      </p>
      {noneRefusal && (
        <p id={reasonId} className="text-muted-foreground text-xs">
          {noneRefusal}
        </p>
      )}
    </section>
  );
}
