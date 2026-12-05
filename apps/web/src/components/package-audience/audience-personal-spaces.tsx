// SPDX-License-Identifier: Apache-2.0

/**
 * « Dans les espaces personnels »: which personal spaces the offer reaches, nobody, the
 * organization's owners and admins, or every member, and one line saying where the chosen one
 * runs. A radio group drawn as segments; a choice that cannot serve is disabled and the group is
 * described by why.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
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
  feminine,
  unavailable,
}: {
  value: PersonalSpacesChoice;
  onValueChange: (value: PersonalSpacesChoice) => void;
  disabled?: boolean;
  /** The package is an integration: the help is worded in the feminine. */
  feminine?: boolean;
  /** A choice that cannot serve, with why (an activation from a personal space refuses « Personne »). */
  unavailable?: { choice: PersonalSpacesChoice; reason: string };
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
        aria-describedby={unavailable ? `${helpId} ${reasonId}` : helpId}
        className="grid grid-cols-3 gap-1"
        value={value}
        onValueChange={(next) => onValueChange(next as PersonalSpacesChoice)}
        disabled={disabled}
      >
        {PERSONAL_SPACES.map((choice) => {
          const blocked = unavailable?.choice === choice;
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
        {t(feminine ? keys.helpIntegration : keys.help)}
      </p>
      {unavailable && (
        <p id={reasonId} className="text-muted-foreground text-xs">
          {unavailable.reason}
        </p>
      )}
    </section>
  );
}
